// server/src/ast/handlers/CopyHandler.js
const { AST_ACTIONS, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { AbilityLookup } = require("../AbilityLookup");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const MAX_COPY_DEPTH = 1;

function abilityContainsCopy(ability) {
  if (!ability || !Array.isArray(ability.effects)) return false;
  return ability.effects.some((ef) => ef && ef.action === AST_ACTIONS.COPY);
}

/**
 * AST handler for `copy` effects (REG v11.1.0 Copy).
 * Copies a target card's non-copy special ability (and optionally printed attributes/stats/brigade)
 * onto the copying card, then activates the copied ability as the final part of completing the copy.
 */
class CopyHandler {
  /**
   * Executes a `copy` AST effect step.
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
    const copyDepth = Number(options._copyDepth || 0);
    if (copyDepth >= MAX_COPY_DEPTH) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.COPY,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          copyChanges: [],
          copiedSnapshots: [],
          skippedDueToLoopGuard: true,
        },
        logEntry: `${player.name}'s copy effect skipped (nested copy forbidden).`,
      };
    }

    const targetDef = effect.target || {};
    const resolved = this._resolveTargets(room, player, targetDef, sourceCard, options, previousSnapshot);
    if (resolved.awaitingTargetSelection) return resolved;

    const targetCard = resolved[0] || null;
    if (!sourceCard || !targetCard) {
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.COPY,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || sourceCard?.id || "",
          copyChanges: [],
          copiedSnapshots: [],
        },
        logEntry: `${player.name} finds no eligible card to copy.`,
      };
    }

    const duration = String(effect.duration || "until_end_of_phase").toLowerCase().trim() || "until_end_of_phase";
    const targetAbilities = targetCard.templateId
      ? AbilityLookup.resolveAbilities(targetCard.templateId, {
          inGameType: targetCard.inGameType,
          inGameAlignment: targetCard.inGameAlignment,
          isStarCard: targetCard.IsStarCard,
          card: targetCard,
          includePassiveModifiers: false,
        })
      : [];

    // REG Copy -> Special Conditions: cannot copy a special ability that contains a copy effect.
    const copyableAbilities = (Array.isArray(targetAbilities) ? targetAbilities : []).filter(
      (ab) => ab && !abilityContainsCopy(ab) && Array.isArray(ab.effects) && ab.effects.length > 0
    );

    const prevCopiedAbilities = Array.isArray(sourceCard._copiedAbilities)
      ? sourceCard._copiedAbilities.map((e) => ({ ...e }))
      : null;
    const prevBrigade = sourceCard.inGameBrigade || "";
    const prevStrength = sourceCard.Strength;
    const prevToughness = sourceCard.Toughness;

    const copyEntry = {
      sourceTargetId: targetCard.id,
      sourceTemplateId: targetCard.templateId || "",
      sourceCardName: targetCard.Name || "",
      duration,
      abilities: copyableAbilities,
    };
    const nextCopiedAbilities = prevCopiedAbilities
      ? [...prevCopiedAbilities.map((e) => ({ ...e })), copyEntry]
      : [copyEntry];
    sourceCard._copiedAbilities = nextCopiedAbilities;

    const copyStats = Boolean(effect.copy_attributes || effect.copy_stats);
    const copyBrigade = Boolean(effect.copy_attributes || effect.copy_brigade);
    let nextBrigade = prevBrigade;
    let nextStrength = prevStrength;
    let nextToughness = prevToughness;

    if (copyBrigade && (targetCard.inGameBrigade || targetCard.Brigade)) {
      nextBrigade = targetCard.inGameBrigade || targetCard.Brigade;
      sourceCard.inGameBrigade = nextBrigade;
    }
    if (copyStats) {
      if (targetCard.Strength !== undefined && targetCard.Strength !== "") {
        nextStrength = targetCard.Strength;
        sourceCard.Strength = nextStrength;
      }
      if (targetCard.Toughness !== undefined && targetCard.Toughness !== "") {
        nextToughness = targetCard.Toughness;
        sourceCard.Toughness = nextToughness;
      }
    }

    const copyChanges = [
      {
        cardId: sourceCard.id,
        prevCopiedAbilities,
        newCopiedAbilities: nextCopiedAbilities.map((e) => ({ ...e })),
        prevBrigade,
        newBrigade: nextBrigade,
        prevStrength,
        newStrength: nextStrength,
        prevToughness,
        newToughness: nextToughness,
        copiedAttributes: copyStats || copyBrigade,
      },
    ];

    ActionTelegraphService.send(room, {
      sourceCardId: sourceCard.id,
      targetCardIds: [targetCard.id],
      action: AST_ACTIONS.COPY,
      durationMs: 500,
    });

    // REG Copy: activate the copied special ability as the last part of completing the copy effect.
    const copiedSnapshots = [];
    if (effect.activate_copied !== false && copyableAbilities.length > 0) {
      const { AstEffectRunner } = require("../AstEffectRunner");
      const copiedAbility = copyableAbilities[0];
      const runRes = AstEffectRunner.runAbility(copiedAbility, {
        ...context,
        card: sourceCard,
        options: {
          ...options,
          targetCardIds: undefined,
          _copyDepth: copyDepth + 1,
          skipSuppressionCheck: true,
        },
      });
      if (Array.isArray(runRes?.snapshots)) {
        copiedSnapshots.push(...runRes.snapshots);
      }
    }

    if (copyStats) {
      BattleService.recalculate(room);
    }

    const logEntry = `${player.name}'s ${formatCardLink(sourceCard)} copies ${formatCardLink(targetCard)}.`;
    logger.info(`[CopyHandler] ${logEntry}`);

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.COPY,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || sourceCard.id,
        duration,
        copyChanges,
        copiedSnapshots,
      },
      logEntry,
    };
  }

  /**
   * Expires duration-bound copy grants across all board zones.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string[]} expiredDurations Duration identifiers to clear.
   */
  static expireCopyEffects(roomOrState, expiredDurations) {
    const state = roomOrState?.state || roomOrState;
    if (!state || !Array.isArray(expiredDurations) || expiredDurations.length === 0) return;
    const set = new Set(expiredDurations);

    const clearCard = (card) => {
      if (!card || !Array.isArray(card._copiedAbilities)) return;
      const kept = card._copiedAbilities.filter(
        (entry) => entry && (entry.duration === "permanent" || !set.has(entry.duration))
      );
      card._copiedAbilities = kept.length > 0 ? kept : undefined;
    };

    for (const c of state.battlefield || []) clearCard(c);
    if (state.players && typeof state.players.forEach === "function") {
      state.players.forEach((p) => {
        if (!p) return;
        for (const list of [p.territory, p.land_of_bondage, p.set_aside, p.artifact]) {
          for (const c of list || []) clearCard(c);
        }
      });
    }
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
      actionType: AST_ACTIONS.COPY,
      previousSnapshot,
    });
    const eligibleIds = (eligible.eligibleCardIds || []).filter((id) => id !== sourceCard?.id);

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
          minTargets: Math.min(1, countInfo.minCount || 1),
          maxTargets: 1,
          minCount: Math.min(1, countInfo.minCount || 1),
          maxCount: 1,
          action: AST_ACTIONS.COPY,
        },
      };
    }

    return eligibleIds
      .slice(0, 1)
      .map((id) => room.cardLookup?.get?.(id))
      .filter(Boolean);
  }
}

module.exports = { CopyHandler };

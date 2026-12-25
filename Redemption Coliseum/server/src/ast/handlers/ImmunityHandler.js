// server/src/ast/handlers/ImmunityHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_MESSAGES, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ConditionEvaluator } = require("../ConditionEvaluator");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for executing IMMUNE, PROTECT, and SET_IMMUNITY ability primitives
 * in accordance with official Redemption REG v11.0.0 guidelines (page 52, line 1723ff).
 */
class ImmunityHandler {
  /**
   * Executes an immune/protect effect.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect object.
   * @param {object} context.item Chronicle item being executed.
   * @param {object} [context.options] Optional parameters.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }}
   */
  static execute(context) {
    const { room, player, effect, item, ability = null, options = {} } = context;

    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const targetDef = effect?.target || {};
    const protectionDef = this._buildProtectionDef(effect, { room, player, sourceCard, ability });

    // Handle zone/pile protection on source card if scopes cover piles or discrete zones
    const PILE_OR_ZONE_SCOPES = ["deck", "hand", "reserve_pile", "discard_pile", "banish_pile"];
    const scopes = Array.isArray(targetDef.scope) ? targetDef.scope : (targetDef.scope ? [targetDef.scope] : []);
    const hasPileOrZoneScope = scopes.some((s) => PILE_OR_ZONE_SCOPES.includes(s));
    const isPureZoneProtection =
      hasPileOrZoneScope &&
      targetDef.selection_mode !== AST_SELECTION_MODES.AUTOMATIC_SELF &&
      scopes.every((s) => PILE_OR_ZONE_SCOPES.includes(s)) &&
      (!targetDef.target_type || targetDef.target_type === "card") &&
      !targetDef.alignment &&
      (!Array.isArray(targetDef.brigades) || targetDef.brigades.length === 0);

    const ONGOING_DURATIONS = new Set([
      "permanent",
      "until_end_of_battle",
      "until_end_of_phase",
      "this_turn",
      "one_round",
      "while_condition",
    ]);
    const isDynamicAura = Boolean(
      (effect?.effect_type === "ongoing" || ONGOING_DURATIONS.has(String(effect?.duration || "").toLowerCase().trim())) &&
      targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_ALL &&
      !isPureZoneProtection
    );
    if (isDynamicAura) {
      const boundRoom = room;
      const sourceCardId = sourceCard?.id || item?.cardId || "";
      const controllerId = player.sessionId || sourceCard?.controllerId || "";
      const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
      const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
      const effectiveScope = hasAnyOf
        ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY)
        : (targetDef.scope || AST_SCOPES.IN_PLAY);
      const allowedZones = new Set(
        TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.SET_IMMUNITY, targetDef)
      );
      const effectiveZoneOwner = hasAnyOf
        ? ""
        : String(targetDef.zone_owner || "").toLowerCase().trim();
      protectionDef.matchesTarget = (liveRoom, candidateCard) => {
        if (!candidateCard) return false;
        if (targetDef.exclude_self === true && sourceCardId && candidateCard.id === sourceCardId) {
          return false;
        }
        const r = liveRoom || boundRoom;
        const logicalZone = TargetSelectionService.isCardSetAside(candidateCard) ? ZONES.SET_ASIDE : candidateCard.zone;
        if (!allowedZones.has(logicalZone)) return false;
        const candidateOwnerId = candidateCard.controllerId || candidateCard.ownerId || "";
        if (effectiveZoneOwner === "controller" && controllerId && candidateOwnerId && candidateOwnerId !== controllerId) {
          return false;
        }
        if (effectiveZoneOwner === "opponent" && controllerId && candidateOwnerId && candidateOwnerId === controllerId) {
          return false;
        }
        const liveSource =
          (sourceCardId ? r?.cardLookup?.get?.(sourceCardId) : null) ||
          sourceCard ||
          (sourceCardId ? { id: sourceCardId, controllerId } : null);
        const livePlayer = (controllerId && r?.state?.players?.get?.(controllerId)) || player;
        return TargetSelectionService.matchesFilter(candidateCard, targetDef, {
          room: r,
          actingPlayer: livePlayer,
          sourceCard: liveSource,
          actionType: AST_ACTIONS.SET_IMMUNITY,
          candidateZone: logicalZone,
          candidateOwnerId,
          skipProtection: true,
        });
      };
    }

    // 1. Resolve targets (skip individual card mutation for pure whole-zone protection like "Protect hand, deck and Reserve")
    const targets = isPureZoneProtection ? [] : this._resolveTargets(room, player, targetDef, sourceCard, options);

    const pileOrZoneScopes = scopes.filter((s) => PILE_OR_ZONE_SCOPES.includes(s));
    let zoneProtectionChange = null;
    if (sourceCard && pileOrZoneScopes.length > 0) {
      zoneProtectionChange = {
        cardId: sourceCard.id,
        prevZoneProtection: sourceCard._zoneProtection ? { ...sourceCard._zoneProtection } : null,
      };
      sourceCard._zoneProtection = {
        ...protectionDef,
        sourceCardId: item?.cardId || sourceCard.id || "",
        scope: pileOrZoneScopes,
      };
    }

    if (targets.length === 0) {
      if (isDynamicAura) {
        const { ProtectionStatusService } = require("../../services/ProtectionStatusService");
        ProtectionStatusService.sync(room);
      }
      logger.info("[ImmunityHandler] No eligible targets found to grant individual immunity/protect.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.SET_IMMUNITY,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          protectedCardIds: [],
          immunityChanges: [],
          zoneProtectionChange,
          protectionDef,
          isDynamicAura,
          targetDef: isDynamicAura ? targetDef : undefined,
        },
        logEntry: `${player.name} activates protection.`,
      };
    }

    // Broadcast action telegraph
    ActionTelegraphService.send(room, {
      sourceCardId: item?.cardId,
      targetCardIds: targets.map((t) => t.card.id),
      action: AST_ACTIONS.SET_IMMUNITY,
      durationMs: 500,
    });

    let battleRecalculateNeeded = false;
    const protectedCardIds = [];
    const immunityChanges = [];
    const logEntries = [];

    for (const { card } of targets) {
      immunityChanges.push({
        cardId: card.id,
        prevIsImmune: Boolean(card.isImmune),
        prevIsProtected: Boolean(card.isProtected),
        prevProtectionReason: card.protectionReason || "",
        prevProtection: card._protection ? { ...card._protection } : null,
      });

      card.isImmune = true;
      card.isProtected = true;
      card.protectionReason = effect.action || "immune";
      card._protection = {
        ...protectionDef,
        sourceCardId: item?.cardId || "",
      };

      protectedCardIds.push(card.id);
      logEntries.push(`${formatCardLink(card)} gains immunity / protection.`);

      if (card.zone === ZONES.BATTLEFIELD) {
        battleRecalculateNeeded = true;
      }
    }

    if (battleRecalculateNeeded) {
      BattleService.recalculate(room);
    }

    const { ProtectionStatusService } = require("../../services/ProtectionStatusService");
    ProtectionStatusService.sync(room);

    const snapshot = {
      action: AST_ACTIONS.SET_IMMUNITY,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      protectedCardIds,
      immunityChanges,
      zoneProtectionChange,
      protectionDef,
      isDynamicAura,
      targetDef: isDynamicAura ? targetDef : undefined,
    };

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" "),
    };
  }

  /**
   * Constructs the structured protection configuration from AST effect data.
   *
   * @private
   * @param {object} effect AST effect.
   * @returns {object} Structured protection definition.
   */
  static _buildProtectionDef(effect, context = {}) {
    const filter = effect?.protection_filter || {};
    const rawProtectedFrom = effect?.protected_from || {};
    const targetDef = effect?.target || {};

    const actions = Array.isArray(filter.actions)
      ? [...filter.actions]
      : (Array.isArray(rawProtectedFrom.actions) ? [...rawProtectedFrom.actions] : []);

    const exceptActions = Array.isArray(filter.except_actions)
      ? [...filter.except_actions]
      : [];

    const cardSources = Array.isArray(filter.card_sources)
      ? [...filter.card_sources]
      : [];

    // Fallbacks from legacy target identifiers
    if (actions.length === 0 && Array.isArray(targetDef.identifiers)) {
      for (const id of targetDef.identifiers) {
        const lower = String(id).toLowerCase();
        if (lower.includes("discard") && !actions.includes("discard")) actions.push("discard");
        if (lower.includes("capture") && !actions.includes("capture")) actions.push("capture");
        if ((lower.includes("banish") || lower.includes("remove")) && !actions.includes("banish")) actions.push("banish");
        if ((lower.includes("convert") || lower.includes("conversion")) && !actions.includes("convert")) actions.push("convert");
        if (lower.includes("negat") && !actions.includes("negate")) actions.push("negate");
        if (lower.includes("interrupt") && !actions.includes("interrupt")) actions.push("interrupt");
        if (lower.includes("band") && !actions.includes("band")) actions.push("band");
      }
    }

    const hasProtectionFilter = Boolean(effect?.protection_filter);
    const brigades = [
      ...(Array.isArray(rawProtectedFrom.brigades) ? rawProtectedFrom.brigades : []),
      ...(!hasProtectionFilter && Array.isArray(targetDef.identifiers)
        ? targetDef.identifiers.filter((id) => id.includes("Brigade"))
        : []),
    ];

    const alignments = [
      ...(Array.isArray(rawProtectedFrom.alignments) ? rawProtectedFrom.alignments : []),
      ...(!hasProtectionFilter && targetDef.alignment ? [targetDef.alignment] : []),
    ];

    const fromHarm = Boolean(
      filter.from_harm ||
      rawProtectedFrom.harm ||
      (effect.action || "").includes("harm") ||
      (targetDef.target_type || "").includes("harm") ||
      (Array.isArray(targetDef.identifiers) && targetDef.identifiers.some((id) => String(id).toLowerCase().includes("harm")))
    );

    const opponent = Boolean(
      rawProtectedFrom.opponent === true ||
      (Array.isArray(targetDef.identifiers) && targetDef.identifiers.some((id) => String(id).toLowerCase().includes("opponent"))) ||
      cardSources.some((cs) => cs.zone_owner === "opponent")
    );

    const duration = effect?.duration || "permanent";
    const whileConditions =
      effect?.while_condition ||
      effect?.conditions ||
      (Array.isArray(context?.ability?.conditions) && context.ability.conditions.length > 0
        ? context.ability.conditions
        : null);

    const isStaticAbility = String(context?.ability?.activation_mode || "").toLowerCase().trim() === "static";
    const normDur = String(duration || "").toLowerCase().trim();
    const def = {
      all_cards: Boolean(filter.all_cards),
      all_abilities: Boolean(filter.all_abilities),
      brigades,
      alignments,
      actions,
      except_actions: exceptActions,
      card_sources: cardSources,
      harm: fromHarm,
      from_harm: fromHarm,
      opponent,
      qualifiers: filter.qualifiers || [],
      scope: targetDef.scope,
      target_type: targetDef.target_type || "",
      zone_owner: targetDef.zone_owner || "",
      exclude_self: Boolean(targetDef.exclude_self),
      sourceCardId: context?.sourceCard?.id || "",
      controllerId: context?.player?.sessionId || context?.sourceCard?.controllerId || "",
      requiresSourceInPlay: Boolean(isStaticAbility || normDur === "permanent" || normDur === "while_condition"),
      createdRound: context?.room?.state?.round || 1,
      duration,
    };

    if (whileConditions && context?.room) {
      const boundRoom = context.room;
      const sourceCardId = context.sourceCard?.id || "";
      const controllerId = context.player?.sessionId || context.sourceCard?.controllerId || "";
      def.whileConditions = whileConditions;
      def.isConditionMet = (liveRoom) => {
        const r = liveRoom || boundRoom;
        const liveSource = sourceCardId ? r?.cardLookup?.get?.(sourceCardId) : context.sourceCard;
        if ((duration === "permanent" || duration === "while_condition") && liveSource) {
          if (liveSource.zone !== ZONES.BATTLEFIELD && liveSource.zone !== ZONES.TERRITORY) {
            return false;
          }
        }
        const livePlayer = (controllerId && r?.state?.players?.get?.(controllerId)) || context.player;
        if (!livePlayer) return false;
        return Boolean(ConditionEvaluator.evaluate(whileConditions, { room: r, player: livePlayer, card: liveSource }).valid);
      };
    }

    return def;
  }

  /**
   * Resolves target cards matching AST criteria.
   *
   * @private
   * @param {import('../../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} actingPlayer Acting player.
   * @param {object} targetDef AST target definition.
   * @param {object} [sourceCard] Source card executing the effect.
   * @param {object} [options] Execution options.
   * @returns {Array<{ card: object, owner: object }>}
   */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options) {
    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    const explicitIds = options.targetCardIds || [];
    if (explicitIds.length > 0) {
      const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
      const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
      const effectiveScope = hasAnyOf
        ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY)
        : (targetDef.scope || AST_SCOPES.IN_PLAY);
      const allowedZones = new Set(
        TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.SET_IMMUNITY, targetDef)
      );
      const explicit = [];
      for (const id of explicitIds) {
        const c = room.cardLookup?.get(id);
        if (!c) continue;
        const logicalZone = TargetSelectionService.isCardSetAside(c) ? ZONES.SET_ASIDE : c.zone;
        if (!allowedZones.has(logicalZone)) continue;
        const filterCtx = {
          room,
          actingPlayer,
          sourceCard,
          actionType: AST_ACTIONS.SET_IMMUNITY,
          candidateZone: logicalZone,
          candidateOwnerId: c.controllerId || c.ownerId,
        };
        if (!TargetSelectionService.matchesFilter(c, targetDef, filterCtx)) continue;
        const owner = room.state.players.get(c.controllerId || c.ownerId) || actingPlayer;
        explicit.push({ card: c, owner });
      }
      return explicit;
    }

    const eligible = TargetSelectionService.resolveEligibleTargets(
      room,
      actingPlayer,
      targetDef,
      { room, actingPlayer, sourceCard, actionType: AST_ACTIONS.SET_IMMUNITY }
    );

    const candidates = [];
    const parsedCount = parseTargetCount(targetDef, undefined, {
      room,
      player: actingPlayer,
      sourceCard,
      eligibleCount: eligible.eligibleCardIds.length,
      options,
    });
    const maxCount = parsedCount.isAll
      ? eligible.eligibleCardIds.length
      : parsedCount.maxCount;

    for (const cardId of eligible.eligibleCardIds) {
      const c = room.cardLookup?.get(cardId);
      if (c) {
        const owner = room.state.players.get(c.controllerId || c.ownerId) || actingPlayer;
        candidates.push({ card: c, owner });
        if (candidates.length >= maxCount) break;
      }
    }

    return candidates;
  }
}

module.exports = { ImmunityHandler };

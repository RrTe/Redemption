// server/src/ast/handlers/GainHandler.js
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ConditionEvaluator } = require("../ConditionEvaluator");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleService } = require("../../services/BattleService");
const { ProtectionStatusService } = require("../../services/ProtectionStatusService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const GRANTABLE_MODIFIERS = new Set([
  "cannot_be_negated",
  "cannot_be_interrupted",
  "cannot_be_prevented",
  "cannot_be_ignored",
  "regardless",
]);

const VALID_DURATIONS = new Set([
  "instant",
  "until_end_of_phase",
  "until_end_of_battle",
  "this_turn",
  "one_round",
  "permanent",
  "while_condition",
]);

/**
 * Handler for AST `action: "gain"` effects.
 * Generically supports:
 * - Modifier grants carried on the parent ability (`cannot_be_negated`, `cannot_be_prevented`,
 *   `cannot_be_interrupted`, `cannot_be_ignored`, `regardless`)
 * - Stat gains (`strength_mod` / `toughness_mod` counters)
 * - Structured attribute/trait/class/brigade/alignment/ability/protection gains
 *
 * Respects Protection/Immunity, duration expiry, and full Chronicle Undo rollback.
 */
class GainHandler {
  /**
   * Executes a `gain` AST effect step.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect node.
   * @param {object} context.item Chronicle item.
   * @param {object} [context.ability] Parent AST ability node.
   * @param {object} [context.options] Optional execution options (`targetCardIds`, `selectedCardIds`).
   * @param {object} [context.previousSnapshot] Prior step snapshot for chaining.
   * @returns {{ success: boolean, awaitingTargetSelection?: boolean, eligible?: object, snapshot?: object|null, logEntry?: string, error?: string }}
   */
  static execute(context) {
    const {
      room,
      player,
      effect,
      item,
      ability = null,
      options = {},
      previousSnapshot = null,
    } = context;

    if (!room || !player || !effect) {
      return { success: false, snapshot: null, error: "Missing gain context" };
    }

    const sourceCard = item?.cardId ? room.cardLookup?.get?.(item.cardId) : null;
    const targetDef = effect.target || {};
    const rawDuration = String(effect.duration || "permanent").toLowerCase().trim();
    const duration = VALID_DURATIONS.has(rawDuration) ? rawDuration : "permanent";

    const resolvedTargets = this._resolveTargets(room, player, targetDef, sourceCard, ability, options, previousSnapshot);
    if (resolvedTargets.awaitingTargetSelection) {
      return resolvedTargets;
    }

    const targets = resolvedTargets;
    if (targets.length === 0) {
      logger.info("[GainHandler] No eligible targets found for action 'gain'.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.GAIN,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          modifications: [],
          gainChanges: [],
          immunityChanges: [],
        },
        logEntry: `${player.name} finds no eligible targets for gain.`,
      };
    }

    ActionTelegraphService.send(room, {
      sourceCardId: item?.cardId || "",
      targetCardIds: targets.map((t) => t.card.id),
      action: AST_ACTIONS.GAIN,
      durationMs: 500,
    });

    const modifierTypes = this._collectGrantableModifiers(effect, ability);
    const sDelta = typeof effect.strength_mod === "number" ? effect.strength_mod : 0;
    const tDelta = typeof effect.toughness_mod === "number" ? effect.toughness_mod : 0;
    const hasStatChange = sDelta !== 0 || tDelta !== 0;

    const grantedBrigade = typeof effect.granted_brigade === "string" ? effect.granted_brigade.trim() : "";
    const grantedClass = typeof effect.granted_class === "string" ? effect.granted_class.trim() : "";
    const grantedAlignment = typeof effect.granted_alignment === "string" ? effect.granted_alignment.trim() : "";
    const grantedAbility = effect.granted_ability || effect.granted_trait || effect.grant || null;
    const protectionFilter = effect.protection_filter || null;

    const whileConditions =
      effect.while_condition ||
      effect.conditions ||
      (duration === "while_condition" && Array.isArray(ability?.conditions) && ability.conditions.length > 0
        ? ability.conditions
        : null);

    const modifications = [];
    const gainChanges = [];
    const immunityChanges = [];
    const logEntries = [];
    let battlefieldAffected = false;
    let protectionSyncNeeded = false;

    for (const { card } of targets) {
      const prevModifiers = Array.isArray(card._grantedModifiers)
        ? card._grantedModifiers.map((m) => ({ ...m }))
        : null;
      const prevGrantedEffects = Array.isArray(card._grantedEffects)
        ? card._grantedEffects.map((g) => ({ ...g }))
        : null;
      const prevBrigade = card.inGameBrigade || "";
      const prevClass = card.Class || "";
      const prevAlignment = card.inGameAlignment || "";
      let changedAttributes = false;

      // 1. Grant modifiers (cannot_be_negated, cannot_be_prevented, cannot_be_interrupted, cannot_be_ignored, regardless)
      if (modifierTypes.length > 0) {
        if (!Array.isArray(card._grantedModifiers)) {
          card._grantedModifiers = [];
        }
        const sourceCardId = item?.cardId || sourceCard?.id || "";
        const controllerId = player.sessionId || sourceCard?.controllerId || "";
        for (const modType of modifierTypes) {
          const entry = {
            id: `gm_${sourceCardId || "src"}_${modType}_${Date.now()}`,
            modifierType: modType,
            sourceCardId,
            duration,
            appliesTo: "all_abilities",
            createdRound: Number(room.state?.round || 1),
          };
          if (whileConditions) {
            const boundRoom = room;
            entry.whileConditions = whileConditions;
            entry.isConditionMet = (liveRoom) => {
              const r = liveRoom || boundRoom;
              const liveSource = sourceCardId ? r?.cardLookup?.get?.(sourceCardId) : sourceCard;
              const livePlayer = (controllerId && r?.state?.players?.get?.(controllerId)) || player;
              if (!livePlayer) return false;
              return Boolean(
                ConditionEvaluator.evaluate(whileConditions, { room: r, player: livePlayer, card: liveSource }).valid
              );
            };
          }
          card._grantedModifiers.push(entry);
          if (modType === "cannot_be_ignored") {
            protectionSyncNeeded = true;
          }
        }
        changedAttributes = true;
      }

      // 2. Grant brigade / class / alignment / ability / trait payload if present
      if (grantedBrigade) {
        const existing = String(card.inGameBrigade || card.Brigade || "").trim();
        const parts = existing ? existing.split(/[/,]\s*/).filter(Boolean) : [];
        if (!parts.some((p) => p.toLowerCase() === grantedBrigade.toLowerCase())) {
          parts.push(grantedBrigade);
          card.inGameBrigade = parts.join("/");
        }
        changedAttributes = true;
      }
      if (grantedClass) {
        const existing = String(card.Class || "").trim();
        const parts = existing ? existing.split(/[/,]\s*/).filter(Boolean) : [];
        if (!parts.some((p) => p.toLowerCase() === grantedClass.toLowerCase())) {
          parts.push(grantedClass);
          card.Class = parts.join(", ");
        }
        changedAttributes = true;
      }
      if (grantedAlignment) {
        card.inGameAlignment = grantedAlignment;
        changedAttributes = true;
      }
      if (grantedAbility) {
        if (!Array.isArray(card._grantedEffects)) {
          card._grantedEffects = [];
        }
        card._grantedEffects.push({
          sourceCardId: item?.cardId || "",
          duration,
          payload: typeof grantedAbility === "object" ? { ...grantedAbility } : String(grantedAbility),
        });
        changedAttributes = true;
      }

      if (changedAttributes || (modifierTypes.length === 0 && !hasStatChange && !protectionFilter)) {
        gainChanges.push({
          cardId: card.id,
          prevModifiers,
          prevGrantedEffects,
          prevBrigade,
          prevClass,
          prevAlignment,
        });
      }

      // 3. Apply stat gains (strength_mod / toughness_mod counters)
      if (hasStatChange && card.counters) {
        const isMap = typeof card.counters.get === "function";
        const hadStr = isMap
          ? card.counters.has("strength_mod")
          : Object.prototype.hasOwnProperty.call(card.counters, "strength_mod");
        const hadTou = isMap
          ? card.counters.has("toughness_mod")
          : Object.prototype.hasOwnProperty.call(card.counters, "toughness_mod");
        const prevStr = Number(isMap ? card.counters.get("strength_mod") || 0 : card.counters.strength_mod || 0);
        const prevTou = Number(isMap ? card.counters.get("toughness_mod") || 0 : card.counters.toughness_mod || 0);
        const nextStr = prevStr + sDelta;
        const nextTou = prevTou + tDelta;
        if (isMap) {
          card.counters.set("strength_mod", nextStr);
          card.counters.set("toughness_mod", nextTou);
        } else {
          card.counters.strength_mod = nextStr;
          card.counters.toughness_mod = nextTou;
        }
        modifications.push({
          cardId: card.id,
          strengthDelta: sDelta,
          toughnessDelta: tDelta,
          prevStrengthMod: prevStr,
          prevToughnessMod: prevTou,
          hadStrengthMod: hadStr,
          hadToughnessMod: hadTou,
          nextStrengthMod: nextStr,
          nextToughnessMod: nextTou,
        });
      }

      // 4. Optional protection_filter grant
      if (protectionFilter) {
        immunityChanges.push({
          cardId: card.id,
          prevIsImmune: Boolean(card.isImmune),
          prevIsProtected: Boolean(card.isProtected),
          prevProtectionReason: card.protectionReason || "",
          prevProtection: card._protection ? { ...card._protection } : null,
        });
        card.isProtected = true;
        card.protectionReason = "gain";
        card._protection = {
          ...protectionFilter,
          sourceCardId: item?.cardId || "",
          duration,
        };
        protectionSyncNeeded = true;
      }

      if (card.zone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }

      const parts = [];
      if (hasStatChange) parts.push(`${sDelta >= 0 ? "+" : ""}${sDelta}/${tDelta >= 0 ? "+" : ""}${tDelta}`);
      if (modifierTypes.length > 0) parts.push(modifierTypes.join(", "));
      if (grantedBrigade) parts.push(`${grantedBrigade} brigade`);
      if (grantedClass) parts.push(grantedClass);
      if (grantedAlignment) parts.push(grantedAlignment);
      if (grantedAbility) parts.push(typeof grantedAbility === "string" ? grantedAbility : "ability");
      if (protectionFilter) parts.push("protection");
      logEntries.push(`${formatCardLink(card)} gains ${parts.join(", ") || "effect"} (${duration}).`);
    }

    if (protectionSyncNeeded) {
      ProtectionStatusService.sync(room);
    }
    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }

    return {
      success: true,
      snapshot: {
        action: AST_ACTIONS.GAIN,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || "",
        duration,
        modifications,
        gainChanges,
        immunityChanges,
      },
      logEntry: logEntries.join(" "),
    };
  }

  /**
   * Expires duration-bound granted modifiers on all cards in play.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string[]} expiredDurations Durations to remove (e.g. `["until_end_of_phase"]`).
   */
  static expireGrantedModifiers(roomOrState, expiredDurations) {
    const state = roomOrState?.state || roomOrState;
    if (!state || !Array.isArray(expiredDurations) || expiredDurations.length === 0) return;
    const set = new Set(expiredDurations);
    let protectionChanged = false;

    const cleanCard = (card) => {
      if (!card) return;
      if (Array.isArray(card._grantedModifiers) && card._grantedModifiers.length > 0) {
        const before = card._grantedModifiers.length;
        card._grantedModifiers = card._grantedModifiers.filter((gm) => !gm || !set.has(gm.duration));
        if (card._grantedModifiers.length !== before) {
          protectionChanged = true;
        }
      }
      if (Array.isArray(card._grantedEffects) && card._grantedEffects.length > 0) {
        card._grantedEffects = card._grantedEffects.filter((ge) => !ge || !set.has(ge.duration));
      }
    };

    for (const c of state.battlefield || []) cleanCard(c);
    if (state.players && typeof state.players.forEach === "function") {
      state.players.forEach((p) => {
        if (!p) return;
        for (const z of [ZONES.TERRITORY, ZONES.LAND_OF_BONDAGE, ZONES.HAND, ZONES.DISCARD, ZONES.RESERVE]) {
          for (const c of p[z] || []) cleanCard(c);
        }
      });
    }

    if (protectionChanged) {
      ProtectionStatusService.sync(roomOrState);
    }
  }

  /** @private */
  static _collectGrantableModifiers(effect, ability) {
    const out = new Set();
    const sources = [effect?.modifiers, ability?.modifiers];
    for (const list of sources) {
      if (!Array.isArray(list)) continue;
      for (const m of list) {
        const t = typeof m === "string" ? m : m?.modifier_type;
        const norm = String(t || "").toLowerCase().trim();
        if (GRANTABLE_MODIFIERS.has(norm)) {
          out.add(norm);
        }
      }
    }
    return Array.from(out);
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, ability, options, previousSnapshot) {
    const selectionMode = targetDef.selection_mode || AST_SELECTION_MODES.AUTOMATIC_ALL;
    if (selectionMode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players?.get?.(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    const explicitIds = Array.isArray(options.targetCardIds) && options.targetCardIds.length > 0
      ? options.targetCardIds
      : (Array.isArray(options.selectedCardIds) ? options.selectedCardIds : []);

    if (explicitIds.length > 0) {
      const results = [];
      for (const id of explicitIds) {
        const card = room.cardLookup?.get?.(id);
        if (!card) continue;
        const owner = room.state.players?.get?.(card.controllerId || card.ownerId) || actingPlayer;
        results.push({ card, owner });
      }
      return results;
    }

    if (selectionMode === AST_SELECTION_MODES.CHAINED_TARGET && previousSnapshot?.movedCards?.length > 0) {
      const chained = [];
      for (const m of previousSnapshot.movedCards) {
        const card = m?.cardId ? room.cardLookup?.get?.(m.cardId) : null;
        if (!card) continue;
        const owner = room.state.players?.get?.(card.controllerId || card.ownerId) || actingPlayer;
        chained.push({ card, owner });
      }
      return chained;
    }

    const eligible = TargetSelectionService.resolveEligibleTargets(room, actingPlayer, targetDef, {
      room,
      actingPlayer,
      sourceCard,
      ability,
      actionType: AST_ACTIONS.GAIN,
      previousSnapshot,
    });

    if (
      (selectionMode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
        selectionMode === AST_SELECTION_MODES.MANUAL_OPPONENT) &&
      eligible.eligibleCardIds.length > 0
    ) {
      const countInfo = parseTargetCount(targetDef, undefined, {
        room,
        player: actingPlayer,
        sourceCard,
        eligibleCount: eligible.eligibleCardIds.length,
        options,
      });
      return {
        awaitingTargetSelection: true,
        eligible: {
          ...eligible,
          selectionMode,
          minCount: countInfo.minCount,
          maxCount: countInfo.maxCount,
          action: AST_ACTIONS.GAIN,
        },
      };
    }

    const countInfo = parseTargetCount(targetDef, undefined, {
      room,
      player: actingPlayer,
      sourceCard,
      eligibleCount: eligible.eligibleCardIds.length,
      options,
    });
    const maxCount = countInfo.isAll ? eligible.eligibleCardIds.length : countInfo.maxCount;
    const out = [];
    for (const cardId of eligible.eligibleCardIds) {
      const card = room.cardLookup?.get?.(cardId);
      if (!card) continue;
      const owner = room.state.players?.get?.(card.controllerId || card.ownerId) || actingPlayer;
      out.push({ card, owner });
      if (out.length >= maxCount) break;
    }
    return out;
  }
}

module.exports = { GainHandler };

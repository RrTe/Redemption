// server/src/ast/ConditionEvaluator.js
const { ZONES } = require("../../../shared/zones");
const { PHASES } = require("../../../shared/phases");
const { AST_ZONE_OWNERS } = require("../../../shared/astConstants");
const { matchesTargetType } = require("../../../shared/cardHierarchy");
const { TargetSelectionService } = require("./TargetSelectionService");
const { AdvantageEvaluator } = require("./AdvantageEvaluator");
const { SearchTracker } = require("../services/SearchTracker");
const logger = require("../utils/logger");

const PRIVATE_CONDITION_ZONES = new Set([
  ZONES.DECK,
  ZONES.HAND,
  ZONES.DISCARD,
  ZONES.RESERVE,
]);

const CALENDAR_MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

/**
 * Pure evaluator for checking ability activation conditions against game state.
 */
class ConditionEvaluator {
  /**
   * @param {object} [deps={}] Optional dependency overrides.
   * @param {object} [deps.targetSelectionService] TargetSelectionService override.
   */
  constructor(deps = {}) {
    this.targetSelectionService = deps.targetSelectionService || null;
  }

  /**
   * Resolves `TargetSelectionService` safely across instance, static, detached,
   * and circular-require call paths.
   *
   * @param {object} [context={}] Evaluation context.
   * @returns {typeof import('./TargetSelectionService').TargetSelectionService} Resolved service.
   * @private
   */
  static _resolveTargetSelectionService(context = {}) {
    const candidate =
      context?.targetSelectionService ||
      this?.targetSelectionService ||
      TargetSelectionService;
    if (candidate) return candidate;
    return require("./TargetSelectionService").TargetSelectionService;
  }

  /**
   * Instance wrapper delegating to static `ConditionEvaluator.evaluate`.
   *
   * @param {Array<object>} conditions List of condition objects from AST.
   * @param {object} [context={}] Game evaluation context.
   * @returns {{ valid: boolean, reason?: string, failedCondition?: object }} Result of condition evaluation.
   */
  evaluate(conditions, context = {}) {
    const mergedContext =
      this?.targetSelectionService && !context?.targetSelectionService
        ? { ...context, targetSelectionService: this.targetSelectionService }
        : context;
    return ConditionEvaluator.evaluate(conditions, mergedContext);
  }

  /**
   * Evaluates an array of conditions against game context.
   *
   * @param {Array<object>} conditions List of condition objects from AST.
   * @param {object} context Game evaluation context.
   * @param {import('../rooms/GameRoom').GameRoom} [context.room] Active game room.
   * @param {object} [context.player] Current acting player.
   * @param {object} [context.card] Active card instance.
   * @returns {{ valid: boolean, reason?: string, failedCondition?: object }} Result of condition evaluation.
   */
  static evaluate(conditions, context = {}) {
    // Empty conditions list means unconditional execution
    if (!Array.isArray(conditions) || conditions.length === 0) {
      return { valid: true };
    }

    const evaluator = this || ConditionEvaluator;
    for (const condition of conditions) {
      const result = evaluator._evaluateSingle(condition, context);
      if (!result.valid) {
        return {
          valid: false,
          reason: result.reason || "Condition failed",
          failedCondition: condition,
        };
      }
    }

    return { valid: true };
  }

  /**
   * Evaluates a single condition object against context.
   *
   * @param {object} condition Single AST condition node.
   * @param {object} context Evaluation context.
   * @returns {{ valid: boolean, reason?: string }} Result for single condition.
   * @private
   */
  static _evaluateSingle(condition, context = {}) {
    if (!condition || !condition.condition_type) {
      return { valid: true };
    }

    const evaluator = this || ConditionEvaluator;
    const targetSelectionService = evaluator._resolveTargetSelectionService(context);
    const { condition_type, operator } = condition;
    const { room, card } = context;

    switch (condition_type) {
      case "phase_check": {
        const currentPhase = room?.state?.currentPhase;
        const requiredPhase = condition.phase || condition.value;
        if (requiredPhase && currentPhase !== requiredPhase) {
          return {
            valid: false,
            reason: `Phase mismatch. Current: ${currentPhase}, Required: ${requiredPhase}`,
          };
        }
        return { valid: true };
      }

      case "zone_check": {
        const { selector, value } = condition;
        // If condition specifies a card selector, evaluate matching cards against game state
        if (selector && typeof selector === "object") {
          const scopes = Array.isArray(selector.scope)
            ? selector.scope.map((s) => String(s || "").toLowerCase())
            : [];
          const actingPlayer =
            context.player ||
            (card?.controllerId ? room?.state?.players?.get?.(card.controllerId) : null);

          // Static "by <Source>" protection condition against an explicit source card
          if (
            context.sourceCard &&
            selector.zone_owner === "either" &&
            scopes.includes("in_play") &&
            (!operator || operator === "==") &&
            (value === 1 || value === true || value === undefined)
          ) {
            const matchesSource = targetSelectionService.matchesFilter(context.sourceCard, selector, {
              room,
              sourceCard: card,
              card,
              skipProtection: true,
            });
            return matchesSource
              ? { valid: true }
              : { valid: false, reason: "Protection source filter did not match interrupting/negating card" };
          }

          // Static "if used by <Actor>" condition against an explicit bearer/actor card
          // or the character an Enhancement/Weapon is currently attached to.
          const isEnhancementCard = Boolean(
            card && (card.IsEnhancement || matchesTargetType(card, "enhancement", card.inGameType || card.Type || ""))
          );
          const inferredAttachedHost =
            !context.actorCard && isEnhancementCard && card?.attachedTo
              ? room?.cardLookup?.get?.(card.attachedTo) || null
              : null;
          const effectiveActorCard = context.actorCard || inferredAttachedHost;

          if (
            effectiveActorCard &&
            selector.zone_owner === "controller" &&
            scopes.includes("battle") &&
            (!operator || operator === "==" || operator === ">=") &&
            (value === 1 || value === true || value === undefined)
          ) {
            const isBattleScopeOnly = scopes.every((s) => s === "battle" || s === "battlefield");
            if (isBattleScopeOnly && (effectiveActorCard.zone || room?.state?.battlefield)) {
              const actorInBattle = Boolean(
                effectiveActorCard.zone === ZONES.BATTLEFIELD ||
                room?.state?.battlefield?.some?.((bc) => bc?.id === effectiveActorCard.id)
              );
              if (!actorInBattle) {
                return { valid: false, reason: "Actor card is not in battle" };
              }
            }
            const actorOwnerId = effectiveActorCard.controllerId || effectiveActorCard.ownerId || "";
            if (actingPlayer?.sessionId && actorOwnerId && actorOwnerId !== actingPlayer.sessionId) {
              return { valid: false, reason: "Actor card is not controlled by acting player" };
            }
            const matchesActor = targetSelectionService.matchesFilter(effectiveActorCard, selector, {
              room,
              actingPlayer,
              sourceCard: card,
              card,
              candidateZone: effectiveActorCard.zone || ZONES.BATTLEFIELD,
              candidateOwnerId: actorOwnerId,
              skipProtection: true,
            });
            return matchesActor
              ? { valid: true }
              : { valid: false, reason: "Actor card filter did not match bearer" };
          }

          const targetValue =
            typeof value === "number"
              ? value
              : (selector.count?.fixed_value ?? 1);
          const checkCount = (matchCount) => {
            if (!operator || operator === "==") {
              if (value === 0 || value === false) return matchCount === 0;
              if (typeof value === "number" && value > 1) return matchCount >= value;
              return matchCount >= 1;
            }
            return evaluator._compareNumbers(matchCount, operator, targetValue);
          };

          const reqActions = Array.isArray(selector.ability_target_actions)
            ? selector.ability_target_actions.map((a) => String(a || "").toLowerCase().trim()).filter(Boolean)
            : [];
          if (selector.targets_abilities === true && reqActions.includes("search")) {
            return evaluator._evaluateSearchHistoryCondition(room, actingPlayer, context, {
              selector,
              operator,
              value,
              timeframe: condition.timeframe,
              scopes,
              checkCount,
              targetValue,
            });
          }

          const privateEval = evaluator._evaluatePrivateZoneSelector(
            room,
            actingPlayer,
            selector,
            context,
            checkCount
          );
          if (privateEval !== null) {
            if (!privateEval.valid) {
              return {
                valid: false,
                reason: `Zone check selector condition failed (found ${privateEval.reportedCount}, required ${operator || "=="} ${targetValue})`,
              };
            }
            return { valid: true };
          }

          const eligible = targetSelectionService.resolveEligibleTargets(
            room,
            actingPlayer,
            selector,
            { room, actionType: "condition_check", card, sourceCard: card, actorCard: context.actorCard, skipProtection: true }
          );
          const matchCount = eligible?.eligibleCardIds ? eligible.eligibleCardIds.length : 0;
          const valid = checkCount(matchCount);

          if (!valid) {
            return {
              valid: false,
              reason: `Zone check selector condition failed (found ${matchCount}, required ${operator || "=="} ${targetValue})`,
            };
          }
          return { valid: true };
        }

        // Fallback: simple card zone check when no selector is specified
        const currentZone = card?.zone;
        const rawRequired = condition.zone || condition.value;
        const requiredZones = Array.isArray(rawRequired)
          ? rawRequired.map((r) => String(r || "").toLowerCase().trim())
          : (rawRequired ? [String(rawRequired).toLowerCase().trim()] : []);

        if (requiredZones.length === 0) {
          return { valid: true };
        }

        if (requiredZones.includes("in_play") || requiredZones.includes("set_aside")) {
          const isSetAside = targetSelectionService.isCardSetAside(card);
          const isInPlay = [ZONES.TERRITORY, ZONES.BATTLEFIELD].includes(currentZone) && !isSetAside;
          const matchesInPlay = requiredZones.includes("in_play") && isInPlay;
          const matchesSetAside = requiredZones.includes("set_aside") && isSetAside;
          if (!matchesInPlay && !matchesSetAside) {
            return {
              valid: false,
              reason: `Zone mismatch. Current: ${isSetAside ? ZONES.SET_ASIDE : currentZone}, Required: ${requiredZones.join(", ")}`,
            };
          }
          return { valid: true };
        }

        if (
          requiredZones.some((z) => [ZONES.BATTLEFIELD, "field_of_battle", "battle"].includes(z))
        ) {
          if (currentZone !== ZONES.BATTLEFIELD) {
            return {
              valid: false,
              reason: `Zone mismatch. Current: ${currentZone}, Required: ${ZONES.BATTLEFIELD}`,
            };
          }
          return { valid: true };
        }

        const normCurrent = String(currentZone || "").toLowerCase();
        if (!requiredZones.some((z) => z === normCurrent || z.replace(/_pile$/, "") === normCurrent.replace(/_pile$/, ""))) {
          return {
            valid: false,
            reason: `Zone mismatch. Current: ${currentZone}, Required: ${requiredZones.join(", ")}`,
          };
        }
        return { valid: true };
      }

      case "count_comparison": {
        const { selector, value } = condition;
        if (!selector || typeof selector !== "object") {
          return { valid: true };
        }
        const { actingPlayer } = evaluator._resolvePlayers(room, card, context);
        const targetValue =
          typeof value === "number"
            ? value
            : (selector.count?.fixed_value ?? 1);
        const checkCount = (cnt) => evaluator._compareNumbers(cnt, operator || ">=", targetValue);

        const privateEval = evaluator._evaluatePrivateZoneSelector(
          room,
          actingPlayer,
          selector,
          context,
          checkCount
        );
        if (privateEval !== null) {
          if (!privateEval.valid) {
            return {
              valid: false,
              reason: `Count comparison failed (found ${privateEval.reportedCount}, required ${operator || ">="} ${targetValue})`,
            };
          }
          return { valid: true };
        }

        const eligible = targetSelectionService.resolveEligibleTargets(
          room,
          actingPlayer,
          selector,
          { room, actionType: "condition_check", card, sourceCard: card, actorCard: context.actorCard, skipProtection: true }
        );
        const matchCount = eligible?.eligibleCardIds ? eligible.eligibleCardIds.length : 0;
        const valid = checkCount(matchCount);
        if (!valid) {
          return {
            valid: false,
            reason: `Count comparison failed (found ${matchCount}, required ${operator || ">="} ${targetValue})`,
          };
        }
        return { valid: true };
      }

      case "hand_advantage": {
        const { selector, value } = condition;
        const { actingPlayer, opponentPlayer } = evaluator._resolvePlayers(room, card, context);
        if (!actingPlayer || !opponentPlayer) {
          return { valid: false, reason: "Missing controller or opponent for hand/board advantage comparison" };
        }

        // Combined threshold check (e.g. "both hands > 4")
        if (selector?.zone_owner === "both" && typeof value === "number" && value > 1) {
          const eligible = targetSelectionService.resolveEligibleTargets(
            room,
            actingPlayer,
            selector,
            { room, actionType: "condition_check", card, sourceCard: card, actorCard: context.actorCard, skipProtection: true }
          );
          const count = eligible?.eligibleCardIds ? eligible.eligibleCardIds.length : 0;
          const valid = evaluator._compareNumbers(count, operator || ">", value);
          return valid
            ? { valid: true }
            : { valid: false, reason: `Combined count comparison failed (${count} ${operator || ">"} ${value})` };
        }

        const scopes = Array.isArray(selector?.scope)
          ? selector.scope.map((s) => String(s || "").toLowerCase())
          : ["hand"];
        const controllerCount = evaluator._countPlayerZoneCards(room, actingPlayer, scopes, context);
        const opponentCount = evaluator._countPlayerZoneCards(room, opponentPlayer, scopes, context);
        const diff = opponentCount - controllerCount;
        const valid = evaluator._evaluateAdvantageDiff(diff, controllerCount, opponentCount, operator, value, selector);
        if (!valid) {
          return {
            valid: false,
            reason: `Advantage check failed (controller=${controllerCount}, opponent=${opponentCount})`,
          };
        }
        return { valid: true };
      }

      case "board_advantage": {
        const { selector } = condition;
        const { actingPlayer, opponentPlayer } = evaluator._resolvePlayers(room, card, context);
        if (!actingPlayer || !opponentPlayer) {
          return { valid: false, reason: "Missing controller or opponent for board advantage comparison" };
        }
        const controllerCount = AdvantageEvaluator.countPlayerCards(room, actingPlayer, {
          includeOutOfPlayBoard: true,
          selector: selector || null,
        });
        const opponentCount = AdvantageEvaluator.countPlayerCards(room, opponentPlayer, {
          includeOutOfPlayBoard: true,
          selector: selector || null,
        });
        const valid = AdvantageEvaluator.evaluateAdvantageComparison(
          controllerCount,
          opponentCount,
          condition,
          evaluator._compareNumbers.bind(evaluator),
          { allowUndefinedAsOpponent: true }
        );
        return valid
          ? { valid: true }
          : { valid: false, reason: `Board advantage check failed (controller=${controllerCount}, opponent=${opponentCount})` };
      }

      case "play_advantage": {
        const { selector, value } = condition;
        const { actingPlayer, opponentPlayer } = evaluator._resolvePlayers(room, card, context);
        if (!actingPlayer) {
          return { valid: false, reason: "Missing controller for play advantage check" };
        }

        // Upstream AST encodes "if you have initiative" as play_advantage == true without a selector
        const inBattleContext =
          room?.state?.currentPhase === PHASES.BATTLE ||
          Boolean(room?.state?.battle?.initiativePlayerId) ||
          Boolean(room?.state?.battle?.rescueAttemptOccurred) ||
          Boolean(room?.state?.battle?.blockOccurred);
        if (!selector && typeof value === "boolean" && inBattleContext) {
          const hasInitiative = Boolean(
            actingPlayer.sessionId &&
            room?.state?.battle?.initiativePlayerId === actingPlayer.sessionId
          );
          const expected = operator === "!=" ? !value : value;
          return hasInitiative === expected
            ? { valid: true }
            : { valid: false, reason: `Initiative check failed (initiative=${room?.state?.battle?.initiativePlayerId || "none"})` };
        }

        // Proud Pharisee variant: "If you have played no Enhancements this turn"
        if (
          selector?.target_type === "enhancement" &&
          selector?.zone_owner === "controller" &&
          typeof value === "number"
        ) {
          const enhCount = AdvantageEvaluator.countEnhancementsPlayedThisTurn(room, actingPlayer);
          const valid = evaluator._compareNumbers(enhCount, operator || "==", value);
          return valid
            ? { valid: true }
            : { valid: false, reason: `Enhancements played check failed (count=${enhCount}, required ${operator || "=="} ${value})` };
        }

        if (!opponentPlayer) {
          return { valid: false, reason: "Missing opponent for play advantage comparison" };
        }
        const controllerCount = AdvantageEvaluator.countPlayerCards(room, actingPlayer, {
          includeOutOfPlayBoard: false,
          selector: selector || null,
        });
        const opponentCount = AdvantageEvaluator.countPlayerCards(room, opponentPlayer, {
          includeOutOfPlayBoard: false,
          selector: selector || null,
        });
        const valid = AdvantageEvaluator.evaluateAdvantageComparison(
          controllerCount,
          opponentCount,
          condition,
          evaluator._compareNumbers.bind(evaluator)
        );
        return valid
          ? { valid: true }
          : { valid: false, reason: `Play advantage check failed (controller=${controllerCount}, opponent=${opponentCount})` };
      }

      case "redeemed_soul_advantage": {
        const { actingPlayer, opponentPlayer } = evaluator._resolvePlayers(room, card, context);
        if (!actingPlayer || !opponentPlayer) {
          return { valid: false, reason: "Missing controller or opponent for redeemed soul advantage comparison" };
        }
        const controllerSouls = AdvantageEvaluator.countRedeemedSouls(actingPlayer);
        const opponentSouls = AdvantageEvaluator.countRedeemedSouls(opponentPlayer);
        const valid = AdvantageEvaluator.evaluateAdvantageComparison(
          controllerSouls,
          opponentSouls,
          condition,
          evaluator._compareNumbers.bind(evaluator)
        );
        return valid
          ? { valid: true }
          : { valid: false, reason: `Redeemed soul advantage check failed (controller=${controllerSouls}, opponent=${opponentSouls})` };
      }

      case "lost_soul_advantage": {
        const { actingPlayer, opponentPlayer } = evaluator._resolvePlayers(room, card, context);
        if (!actingPlayer || !opponentPlayer) {
          return { valid: false, reason: "Missing controller or opponent for lost soul advantage comparison" };
        }
        const controllerLostSouls = AdvantageEvaluator.countLostSouls(room, actingPlayer);
        const opponentLostSouls = AdvantageEvaluator.countLostSouls(room, opponentPlayer);
        const valid = AdvantageEvaluator.evaluateAdvantageComparison(
          controllerLostSouls,
          opponentLostSouls,
          condition,
          evaluator._compareNumbers.bind(evaluator)
        );
        return valid
          ? { valid: true }
          : { valid: false, reason: `Lost soul advantage check failed (controller=${controllerLostSouls}, opponent=${opponentLostSouls})` };
      }

      case "is_turn_of": {
        const { actingPlayer, opponentPlayer } = evaluator._resolvePlayers(room, card, context);
        const activePlayerId = room?.state?.activePlayer || "";
        const targetOwner = condition.selector?.zone_owner;
        const targetPlayerId =
          targetOwner === "opponent" || condition.value === "opponent"
            ? opponentPlayer?.sessionId
            : actingPlayer?.sessionId;
        const expected = condition.value === false || condition.value === 0 ? false : true;
        const isTargetTurn = Boolean(activePlayerId && targetPlayerId && activePlayerId === targetPlayerId);
        const valid = operator === "!=" ? isTargetTurn !== expected : isTargetTurn === expected;
        return valid
          ? { valid: true }
          : { valid: false, reason: `Turn check failed (active=${activePlayerId || "none"}, expected=${targetPlayerId || "unknown"}:${expected})` };
      }

      case "was_cost_paid": {
        const actualPaid = Boolean(
          context.wasCostPaid ??
          context.costPaid ??
          context.item?.wasCostPaid ??
          card?._lastCostPaid ??
          false
        );
        const expected = condition.value === undefined ? true : Boolean(condition.value);
        const valid = operator === "!=" ? actualPaid !== expected : actualPaid === expected;
        return valid
          ? { valid: true }
          : { valid: false, reason: `Cost payment check failed (actual=${actualPaid}, expected=${expected})` };
      }

      case "brigade_advantage": {
        const { selector } = condition;
        const { actingPlayer, opponentPlayer } = evaluator._resolvePlayers(room, card, context);
        if (!actingPlayer || !opponentPlayer) {
          return { valid: false, reason: "Missing controller or opponent for brigade advantage comparison" };
        }
        const controllerBrigades = AdvantageEvaluator.countDistinctBrigades(room, actingPlayer, {
          selector: selector || null,
        });
        const opponentBrigades = AdvantageEvaluator.countDistinctBrigades(room, opponentPlayer, {
          selector: selector || null,
        });
        const valid = AdvantageEvaluator.evaluateAdvantageComparison(
          controllerBrigades,
          opponentBrigades,
          condition,
          evaluator._compareNumbers.bind(evaluator),
          { allowUndefinedAsOpponent: true }
        );
        return valid
          ? { valid: true }
          : { valid: false, reason: `Brigade advantage check failed (controller=${controllerBrigades}, opponent=${opponentBrigades})` };
      }

      case "brigade_count": {
        const { selector, value } = condition;
        if (!selector || typeof selector !== "object") {
          return { valid: true };
        }
        const { actingPlayer } = evaluator._resolvePlayers(room, card, context);
        const targetValue =
          typeof value === "number"
            ? value
            : (selector.count?.fixed_value ?? 1);
        const checkBrigades = (cnt) => evaluator._compareNumbers(cnt, operator || ">=", targetValue);

        if (selector.zone_owner === AST_ZONE_OWNERS.EITHER) {
          const playersToScan = targetSelectionService._getPlayersToScan(room, actingPlayer, AST_ZONE_OWNERS.EITHER);
          const perPlayerCounts = playersToScan.map((p) =>
            AdvantageEvaluator.countDistinctBrigades(room, p, { selector })
          );
          const valid = perPlayerCounts.some((cnt) => checkBrigades(cnt));
          return valid
            ? { valid: true }
            : { valid: false, reason: `Brigade count failed (found ${perPlayerCounts.join("/") || "0"}, required ${operator || ">="} ${targetValue})` };
        }

        const eligible = targetSelectionService.resolveEligibleTargets(
          room,
          actingPlayer,
          selector,
          { room, actionType: "condition_check", card, sourceCard: card, actorCard: context.actorCard, skipProtection: true }
        );
        const matchedCards = (eligible?.eligibleCardIds || [])
          .map((cid) => evaluator._lookupRoomCard(room, cid))
          .filter(Boolean);
        const distinctBrigades = AdvantageEvaluator.collectDistinctBrigadesFromCards(matchedCards).size;
        const valid = checkBrigades(distinctBrigades);
        return valid
          ? { valid: true }
          : { valid: false, reason: `Brigade count failed (found ${distinctBrigades}, required ${operator || ">="} ${targetValue})` };
      }

      case "calendar_month": {
        const rawVal = condition.value;
        if (rawVal === undefined || rawVal === null || rawVal === "") {
          return { valid: true };
        }
        const rawDate = context.now ?? context.date ?? room?.state?.currentDate ?? new Date();
        const dateObj = rawDate instanceof Date ? rawDate : new Date(rawDate);
        if (Number.isNaN(dateObj.getTime())) {
          return { valid: false, reason: "Invalid date for calendar_month condition" };
        }
        const currentMonthIdx = dateObj.getMonth();
        const currentMonthName = CALENDAR_MONTHS[currentMonthIdx];
        let matchesMonth = false;
        if (typeof rawVal === "number") {
          matchesMonth = currentMonthIdx + 1 === rawVal;
        } else {
          const targetMonth = String(rawVal).trim().toLowerCase();
          matchesMonth = currentMonthName === targetMonth || String(currentMonthIdx + 1) === targetMonth;
        }
        const valid = operator === "!=" ? !matchesMonth : matchesMonth;
        return valid
          ? { valid: true }
          : { valid: false, reason: `Calendar month check failed (current=${currentMonthName}, required ${operator || "=="} ${rawVal})` };
      }

      case "searched_this_turn":
      case "searched_this_phase":
      case "searched_this_battle":
      case "search_history": {
        const { actingPlayer } = evaluator._resolvePlayers(room, card, context);
        const selector = condition.selector || { zone_owner: condition.zone_owner || AST_ZONE_OWNERS.OPPONENT };
        const targetValue = typeof condition.value === "number" ? condition.value : 1;
        const isPhaseScoped =
          condition_type === "searched_this_phase" ||
          condition_type === "searched_this_battle" ||
          ["phase", "battle"].includes(String(condition.timeframe || "").toLowerCase().trim());
        const checkCount = (cnt) => {
          if (!operator || operator === "==") {
            if (condition.value === 0 || condition.value === false) return cnt === 0;
            return cnt >= targetValue;
          }
          return evaluator._compareNumbers(cnt, operator, targetValue);
        };
        return evaluator._evaluateSearchHistoryCondition(room, actingPlayer, context, {
          selector,
          operator,
          value: condition.value,
          timeframe: isPhaseScoped ? "phase" : "turn",
          scopes: [],
          checkCount,
          targetValue,
        });
      }

      default:
        logger.debug(
          `[ConditionEvaluator] Unhandled condition type '${condition_type}', passing conditionally.`
        );
        return { valid: true };
    }
  }

  /** @private */
  static _evaluateSearchHistoryCondition(room, actingPlayer, context, opts) {
    const targetSelectionService = (this || ConditionEvaluator)._resolveTargetSelectionService(context);
    const { selector = {}, operator, timeframe, scopes = [], checkCount, targetValue } = opts;
    const tf = String(timeframe || "").toLowerCase().trim();
    const isPhaseScoped =
      tf === "phase" || tf === "battle" || (scopes.length === 1 && scopes[0] === "battle");
    const targetPlayers = targetSelectionService._getPlayersToScan(
      room,
      actingPlayer,
      selector.zone_owner || AST_ZONE_OWNERS.OPPONENT,
      context
    );
    const totalSearches = targetPlayers.reduce(
      (sum, p) =>
        sum +
        (isPhaseScoped
          ? SearchTracker.getPhaseSearchCount(room, p.sessionId)
          : SearchTracker.getTurnSearchCount(room, p.sessionId)),
      0
    );
    if (!checkCount(totalSearches)) {
      return {
        valid: false,
        reason: `Search history check failed (${isPhaseScoped ? "phase" : "turn"} count=${totalSearches}, required ${operator || "=="} ${targetValue})`,
      };
    }
    return { valid: true };
  }

  /**
   * Resolves a card instance by ID from `room.cardLookup` or room zone collections.
   *
   * @private
   */
  static _lookupRoomCard(room, cardId) {
    if (!room || !cardId) return null;
    if (room.cardLookup?.get) {
      const found = room.cardLookup.get(cardId);
      if (found) return found;
    }
    const bfMatch = (room.state?.battlefield || []).find?.((c) => c?.id === cardId);
    if (bfMatch) return bfMatch;
    if (room.state?.players && typeof room.state.players.values === "function") {
      for (const p of room.state.players.values()) {
        for (const z of Object.values(ZONES)) {
          const found = p[z]?.find?.((c) => c?.id === cardId);
          if (found) return found;
        }
      }
    }
    return null;
  }

  /**
   * Compares two numeric counts with standard AST relational operators.
   *
   * @private
   */
  static _compareNumbers(actual, operator, targetValue) {
    switch (operator) {
      case ">=":
        return actual >= targetValue;
      case "<=":
        return actual <= targetValue;
      case ">":
        return actual > targetValue;
      case "<":
        return actual < targetValue;
      case "!=":
        return actual !== targetValue;
      case "==":
      default:
        return actual === targetValue;
    }
  }

  /**
   * Resolves controller and opponent player objects from game room state.
   *
   * @private
   */
  static _resolvePlayers(room, card, context) {
    const controllerId = context.player?.sessionId || card?.controllerId || card?.ownerId;
    const playersMap = room?.state?.players;
    const actingPlayer =
      context.player ||
      (controllerId && playersMap?.get ? playersMap.get(controllerId) : null) ||
      null;
    let opponentPlayer = null;
    if (playersMap && typeof playersMap.forEach === "function") {
      playersMap.forEach((p, key) => {
        const pid = p?.sessionId || key;
        if (!opponentPlayer && actingPlayer && pid !== (actingPlayer.sessionId || controllerId)) {
          opponentPlayer = p;
        }
      });
    }
    return { actingPlayer, opponentPlayer };
  }

  /**
   * Evaluates a condition selector targeting private player zones (deck, hand, discard, reserve),
   * bypassing pile-container short-circuiting and evaluating `zone_owner: "either"` per player
   * (REG v11.1.0 lines 482-484, e.g. Grain Tenders: "if a player has 10 or fewer cards in deck").
   * Returns `null` when the selector does not require private-zone handling.
   *
   * @private
   */
  static _evaluatePrivateZoneSelector(room, actingPlayer, selector, context, predicate) {
    if (!room || !selector || !selector.scope) return null;
    const targetSelectionService = (this || ConditionEvaluator)._resolveTargetSelectionService(context);
    const zones = targetSelectionService._resolveTargetZones(selector.scope);
    const isPrivateOnly = zones.length > 0 && zones.every((z) => PRIVATE_CONDITION_ZONES.has(z));
    const isPileShaped = targetSelectionService._isPileTargeting(
      selector.scope,
      selector.target_type,
      selector,
      { actionType: "condition_check" }
    );
    const isEitherPrivate = selector.zone_owner === AST_ZONE_OWNERS.EITHER && isPrivateOnly;
    if (!isEitherPrivate && !isPileShaped) {
      return null;
    }

    const playersToScan = targetSelectionService._getPlayersToScan(
      room,
      actingPlayer,
      selector.zone_owner || AST_ZONE_OWNERS.CONTROLLER
    );
    const countForPlayer = (p) => {
      let count = 0;
      for (const zName of zones) {
        const zoneCards = targetSelectionService.getLogicalZoneCards(room, p, zName);
        for (const c of zoneCards) {
          if (
            targetSelectionService.matchesFilter(c, selector, {
              room,
              actingPlayer,
              card: context.card,
              sourceCard: context.card,
              actorCard: context.actorCard,
              actionType: "condition_check",
              candidateZone: zName,
              candidateOwnerId: p.sessionId,
              skipProtection: true,
            })
          ) {
            count++;
          }
        }
      }
      return count;
    };

    if (isEitherPrivate) {
      const perPlayerCounts = playersToScan.map(countForPlayer);
      const valid = perPlayerCounts.some((cnt) => predicate(cnt));
      return { valid, reportedCount: perPlayerCounts.join("/") || "0" };
    }

    const total = playersToScan.reduce((sum, p) => sum + countForPlayer(p), 0);
    return { valid: predicate(total), reportedCount: total };
  }

  /**
   * Counts cards belonging to a player across requested scopes ("hand", "in_play", "set_aside").
   *
   * @private
   */
  static _countPlayerZoneCards(room, player, scopes, context = {}) {
    if (scopes.includes("in_play") || scopes.includes("set_aside")) {
      const targetSelectionService = (this || ConditionEvaluator)._resolveTargetSelectionService(context);
      const pid = player?.sessionId || player?.id;
      let total = 0;
      if (scopes.includes("in_play")) {
        total += targetSelectionService.getLogicalZoneCards(room, player, ZONES.TERRITORY).length;
        total += Array.isArray(room?.state?.battlefield)
          ? room.state.battlefield.filter((c) => (c?.controllerId || c?.ownerId) === pid).length
          : 0;
      }
      if (scopes.includes("set_aside")) {
        total += targetSelectionService.getLogicalZoneCards(room, player, ZONES.SET_ASIDE).length;
      }
      return total;
    }
    return typeof player?.hand?.length === "number" ? player.hand.length : 0;
  }

  /**
   * Evaluates opponent-minus-controller card advantage differences across AST variants.
   *
   * @private
   */
  static _evaluateAdvantageDiff(diff, controllerCount, opponentCount, operator, value, selector) {
    const owner = selector?.zone_owner;
    if (operator === ">") {
      if (value === undefined || value === 0 || value === "opponent") {
        return owner === "controller" ? controllerCount > opponentCount : opponentCount > controllerCount;
      }
      return diff > Number(value);
    }
    if (operator === ">=") {
      return typeof value === "number" ? diff >= value : opponentCount >= controllerCount;
    }
    if (operator === "<") {
      if (value === undefined || value === 0) {
        return owner === "opponent" ? opponentCount < controllerCount : controllerCount < opponentCount;
      }
      return diff < Number(value);
    }
    if (operator === "<=") {
      return typeof value === "number" ? diff <= value : opponentCount <= controllerCount;
    }
    if (operator === "==") {
      if (!selector && value === undefined) {
        return opponentCount === controllerCount;
      }
      if (value === "opponent" || value === 1 || owner === "opponent") {
        return opponentCount > controllerCount;
      }
      if (owner === "controller" && value === undefined) {
        return controllerCount > opponentCount;
      }
      return typeof value === "number" ? diff === value : opponentCount === controllerCount;
    }
    return false;
  }
}

module.exports = { ConditionEvaluator };

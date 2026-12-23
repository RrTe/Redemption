// server/src/ast/handlers/ModifyNumbersHandler.js
const { moveCard, getZoneCollection } = require("../../services/cardService");
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { AST_ACTIONS, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { ProtectionService } = require("../../../../shared/rules/ProtectionService");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { AttachedCardService } = require("../AttachedCardService");
const { DynamicValueResolver } = require("../DynamicValueResolver");
const { SpecialInitiativeService } = require("../../services/SpecialInitiativeService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { BattleCalculator } = require("../../../../shared/BattleCalculator");
const { BattleService } = require("../../services/BattleService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

/**
 * Handler for executing MODIFY_STATS ability primitives (signed integers & DynamicValue).
 * Updates dynamic strength and toughness counters on cards and synchronizes battle numbers.
 */
class ModifyNumbersHandler {
  /**
   * Executes a modify stats effect.
   *
   * @param {object} context Execution context.
   * @param {import('../../rooms/GameRoom').GameRoom} context.room Active game room.
   * @param {object} context.player Acting player.
   * @param {object} context.effect AST effect object.
   * @param {object} context.item Chronicle item being executed.
   * @param {object} [context.options] Optional execution flags (e.g. explicit targetCardIds).
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null, stepSnapshots = null } = context;

    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const targetDef = effect?.target || {};

    // 1. Derive directional hint for protection pre-filtering (increase vs decrease)
    const hintDelta = (modSpec) => {
      if (typeof modSpec === "number") return modSpec;
      const mult = modSpec?.dynamic?.multiplier;
      return typeof mult === "number" ? mult : 0;
    };
    const sHint = hintDelta(effect?.strength_mod);
    const tHint = hintDelta(effect?.toughness_mod);

    // 2. Resolve target cards
    const targets = this._resolveTargets(room, player, targetDef, sourceCard, options, {
      previousSnapshot,
      stepSnapshots,
      strengthDelta: sHint,
      toughnessDelta: tHint,
      actorCard: context.actorCard,
    });

    if ((options.specialInitiativeDeclined && !options.preStatModifySi) || options.zeroToughnessDiscardOnly) {
      if (room.state?.battle) {
        room.state.battle.specialInitiativePlayerId = "";
      }
      const discardedSnapshots = [];
      const attachmentChanges = [];
      const logEntries = [];
      let battlefieldAffected = false;

      const defeatedTargets = targets.filter(({ card }) => {
        if (card.zone === ZONES.BATTLEFIELD && BattleCalculator.isCharacter(card)) {
          const stats = BattleCalculator.getCardStats(card);
          return stats.toughness <= 0;
        }
        return false;
      });

      const { AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
      const { ReplacementEffectService } = require("../../services/ReplacementEffectService");
      const replRes = ReplacementEffectService.interceptTargets(
        room,
        player,
        defeatedTargets,
        () => [
          AST_TRIGGER_EVENTS.WOULD_BE_DEFEATED,
          AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED,
          AST_TRIGGER_EVENTS.WOULD_BE_REMOVED_FROM_BATTLE,
        ],
        {
          item,
          sourceCard,
          ability: context.ability || null,
          originalAction: AST_ACTIONS.DISCARD,
          options,
          extraResumeOptions: { zeroToughnessDiscardOnly: true },
        }
      );
      if (replRes.awaitingConfirmation) {
        return { success: true, handled: true, awaitingConfirmation: true };
      }
      if (replRes.awaitingTargetSelection) {
        return { success: true, handled: true, awaitingTargetSelection: true };
      }
      const remainingDefeated = replRes.remainingTargets;
      if (replRes.logEntries.length > 0) logEntries.push(...replRes.logEntries);
      if (replRes.battlefieldAffected) battlefieldAffected = true;

      if (remainingDefeated.length > 0) {
        ActionTelegraphService.send(room, {
          sourceCardId: item?.cardId,
          targetCardIds: remainingDefeated.map((t) => t.card.id),
          action: AST_ACTIONS.DISCARD,
          durationMs: 500,
        });
      }

      for (const { card, owner } of remainingDefeated) {
        const snapEntries = this._discardDefeatedCard(room, card, owner, attachmentChanges);
        discardedSnapshots.push(...snapEntries);
        logEntries.push(`${formatCardLink(card)} was defeated due to zero toughness and discarded.`);
        battlefieldAffected = true;
      }

      if (battlefieldAffected) {
        BattleService.recalculate(room);
      }

      this._emitZeroToughnessTriggers(room, remainingDefeated.map((t) => ({ card: t.card, wasInBattle: true })), sourceCard);

      const declinedSnap = {
        action: AST_ACTIONS.MODIFY_STATS,
        timestamp: Date.now(),
        playerId: player.sessionId,
        cardId: item?.cardId || "",
        movedCards: discardedSnapshots,
        discardedCards: discardedSnapshots,
      };
      if (attachmentChanges.length > 0) declinedSnap.attachmentChanges = attachmentChanges;
      if (replRes.replacementSnapshots.length > 0) declinedSnap.replacementSnapshots = replRes.replacementSnapshots;

      return {
        success: true,
        snapshot: declinedSnap,
        logEntry: logEntries.join(" ") || "Defeated characters discarded.",
      };
    }

    if (targets.length === 0) {
      logger.info("[ModifyNumbersHandler] No targets found to modify stats.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.MODIFY_STATS,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          modifications: [],
        },
        logEntry: `${player.name} modifies stats, but no eligible targets were found.`,
      };
    }

    const modifications = [];
    const appliedTargets = [];
    const logEntries = [];
    const allReplacementSnapshots = [];
    let battlefieldAffected = false;

    const plannedTargets = [];
    for (const { card, owner } of targets) {
      const currentStats = BattleCalculator.getCardStats(card);
      const evalCtx = {
        room,
        player,
        sourceCard,
        targetCard: card,
        previousSnapshot,
        stepSnapshots,
        costSnapshot: context.costSnapshot,
        variables: context.variables,
        options,
      };
      const sDelta = DynamicValueResolver.resolveStatDelta(effect?.strength_mod, "strength", currentStats.strength, evalCtx);
      const tDelta = DynamicValueResolver.resolveStatDelta(effect?.toughness_mod, "toughness", currentStats.toughness, evalCtx);

      if (
        sourceCard &&
        card.id !== sourceCard.id &&
        ProtectionService.isProtected(card, sourceCard, AST_ACTIONS.MODIFY_STATS, {
          room,
          actorCard: context.actorCard,
          strengthDelta: sDelta,
          toughnessDelta: tDelta,
        })
      ) {
        continue;
      }

      const isHarmful =
        (sDelta < 0 || tDelta < 0) &&
        ((card.controllerId || owner?.sessionId) !== player.sessionId ||
          (sourceCard && ProtectionService.isHarmful(card, sourceCard)));
      const isLethalBattle =
        card.zone === ZONES.BATTLEFIELD &&
        BattleCalculator.isCharacter(card) &&
        (currentStats.toughness + tDelta) <= 0;
      plannedTargets.push({ card, owner, sDelta, tDelta, isHarmful, isLethalBattle });
    }

    const { AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
    const { ReplacementEffectService } = require("../../services/ReplacementEffectService");

    // REG L4648-4649: If a lethal stat drop has a would_be_harmed replacement, SI runs before instead
    const lethalHarm = plannedTargets.filter((p) => p.isHarmful && p.isLethalBattle);
    if (
      !options.specialInitiativeDeclined &&
      !options.skipSpecialInitiative &&
      lethalHarm.length > 0 &&
      ReplacementEffectService.hasMatchingReplacement(
        room,
        player,
        lethalHarm,
        () => [AST_TRIGGER_EVENTS.WOULD_BE_HARMED],
        { item, sourceCard, originalAction: AST_ACTIONS.MODIFY_STATS, options }
      )
    ) {
      const siPreRes = SpecialInitiativeService.checkAndTrigger(
        room,
        player,
        lethalHarm,
        item,
        { ...options, preStatModifySi: true },
        "defeated due to zero toughness"
      );
      if (siPreRes) return siPreRes;
    }

    const harmfulPlanned = plannedTargets.filter((p) => p.isHarmful);
    const harmRepl = ReplacementEffectService.interceptTargets(
      room,
      player,
      harmfulPlanned,
      () => [AST_TRIGGER_EVENTS.WOULD_BE_HARMED],
      { item, sourceCard, originalAction: AST_ACTIONS.MODIFY_STATS, options }
    );
    if (harmRepl.awaitingConfirmation) {
      return { success: true, handled: true, awaitingConfirmation: true };
    }
    const replacedHarmIds = new Set(harmRepl.replacedTargets.map((t) => t.card?.id).filter(Boolean));
    if (harmRepl.replacementSnapshots.length > 0) allReplacementSnapshots.push(...harmRepl.replacementSnapshots);
    if (harmRepl.logEntries.length > 0) logEntries.push(...harmRepl.logEntries);
    if (harmRepl.battlefieldAffected) battlefieldAffected = true;

    for (const { card, owner, sDelta, tDelta } of plannedTargets) {
      if (replacedHarmIds.has(card.id)) continue;
      appliedTargets.push({ card, owner });

      const hadStrengthMod = typeof card.counters?.has === "function"
        ? card.counters.has("strength_mod")
        : Object.prototype.hasOwnProperty.call(card.counters || {}, "strength_mod");
      const hadToughnessMod = typeof card.counters?.has === "function"
        ? card.counters.has("toughness_mod")
        : Object.prototype.hasOwnProperty.call(card.counters || {}, "toughness_mod");
      const prevStrMod = typeof card.counters?.get === "function"
        ? (card.counters.get("strength_mod") || 0)
        : (card.counters?.strength_mod || 0);
      const prevToughMod = typeof card.counters?.get === "function"
        ? (card.counters.get("toughness_mod") || 0)
        : (card.counters?.toughness_mod || 0);

      const newStrMod = prevStrMod + sDelta;
      const newToughMod = prevToughMod + tDelta;

      if (typeof card.counters?.set === "function") {
        card.counters.set("strength_mod", newStrMod);
        card.counters.set("toughness_mod", newToughMod);
      } else if (card.counters) {
        card.counters.strength_mod = newStrMod;
        card.counters.toughness_mod = newToughMod;
      }

      modifications.push({
        cardId: card.id,
        name: card.Name,
        strengthDelta: sDelta,
        toughnessDelta: tDelta,
        hadStrengthMod,
        hadToughnessMod,
        prevStrengthMod: prevStrMod,
        prevToughnessMod: prevToughMod,
        newStrengthMod: newStrMod,
        newToughnessMod: newToughMod,
      });

      const sSign = sDelta >= 0 ? `+${sDelta}` : `${sDelta}`;
      const tSign = tDelta >= 0 ? `+${tDelta}` : `${tDelta}`;
      logEntries.push(`${formatCardLink(card)} numbers modified by ${sSign}/${tSign}.`);

      if (card.zone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }
    }

    // Broadcast action telegraph for applied targets
    if (appliedTargets.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: item?.cardId,
        targetCardIds: appliedTargets.map((t) => t.card.id),
        action: AST_ACTIONS.MODIFY_STATS,
        durationMs: 500,
      });
    }

    // REG line 1815: Check characters whose toughness drops to 0 or less
    const defeatedCombatants = [];
    const defeatedNonBattle = [];
    const defeatedDiscards = [];
    const nonBattleZeroToughness = [];
    const attachmentChanges = [];
    for (const { card, owner } of appliedTargets) {
      if (BattleCalculator.isCharacter(card)) {
        const stats = BattleCalculator.getCardStats(card);
        if (stats.toughness <= 0) {
          if (card.zone === ZONES.BATTLEFIELD) {
            defeatedCombatants.push({ card, owner });
          } else {
            defeatedNonBattle.push({ card, owner });
          }
        }
      }
    }

    if (defeatedNonBattle.length > 0) {
      const nbRepl = ReplacementEffectService.interceptTargets(
        room,
        player,
        defeatedNonBattle,
        () => [AST_TRIGGER_EVENTS.WOULD_BE_DEFEATED, AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED],
        {
          item,
          sourceCard,
          originalAction: AST_ACTIONS.DISCARD,
          options,
          extraResumeOptions: { zeroToughnessDiscardOnly: true },
        }
      );
      if (nbRepl.awaitingConfirmation) {
        this._recordPartialModifySnapshot(room, player, item, modifications, defeatedDiscards, attachmentChanges, allReplacementSnapshots);
        if (battlefieldAffected) BattleService.recalculate(room);
        return { success: true, handled: true, awaitingConfirmation: true };
      }
      if (nbRepl.replacementSnapshots.length > 0) allReplacementSnapshots.push(...nbRepl.replacementSnapshots);
      if (nbRepl.logEntries.length > 0) logEntries.push(...nbRepl.logEntries);
      if (nbRepl.battlefieldAffected) battlefieldAffected = true;

      for (const { card, owner } of nbRepl.remainingTargets) {
        const snapEntries = this._discardDefeatedCard(room, card, owner, attachmentChanges);
        defeatedDiscards.push(...snapEntries);
        nonBattleZeroToughness.push({ card, wasInBattle: false });
        logEntries.push(`${formatCardLink(card)} was defeated due to zero toughness and discarded.`);
      }
    }

    const battleZeroToughness = [];
    if (defeatedCombatants.length > 0) {
      // Check Special Initiative if removing these combatants clears all opponent characters in battle
      const siResult = SpecialInitiativeService.checkAndTrigger(
        room,
        player,
        defeatedCombatants,
        item,
        options,
        "defeated due to zero toughness"
      );
      if (siResult) {
        this._recordPartialModifySnapshot(room, player, item, modifications, defeatedDiscards, attachmentChanges, allReplacementSnapshots);
        if (battlefieldAffected) {
          BattleService.recalculate(room);
        }
        return siResult;
      }

      const bRepl = ReplacementEffectService.interceptTargets(
        room,
        player,
        defeatedCombatants,
        () => [
          AST_TRIGGER_EVENTS.WOULD_BE_DEFEATED,
          AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED,
          AST_TRIGGER_EVENTS.WOULD_BE_REMOVED_FROM_BATTLE,
        ],
        {
          item,
          sourceCard,
          originalAction: AST_ACTIONS.DISCARD,
          options,
          extraResumeOptions: { zeroToughnessDiscardOnly: true },
        }
      );
      if (bRepl.awaitingConfirmation) {
        this._recordPartialModifySnapshot(room, player, item, modifications, defeatedDiscards, attachmentChanges, allReplacementSnapshots);
        if (battlefieldAffected) BattleService.recalculate(room);
        return { success: true, handled: true, awaitingConfirmation: true };
      }
      if (bRepl.replacementSnapshots.length > 0) allReplacementSnapshots.push(...bRepl.replacementSnapshots);
      if (bRepl.logEntries.length > 0) logEntries.push(...bRepl.logEntries);
      if (bRepl.battlefieldAffected) battlefieldAffected = true;

      // Discard any remaining un-replaced combatants:
      for (const { card, owner } of bRepl.remainingTargets) {
        logger.info(`[ModifyNumbersHandler] ${card.Name} reduced to <= 0 toughness. Discarding.`);
        const snapEntries = this._discardDefeatedCard(room, card, owner, attachmentChanges);
        defeatedDiscards.push(...snapEntries);
        battleZeroToughness.push({ card, wasInBattle: true });
        logEntries.push(`${formatCardLink(card)} was defeated due to zero toughness and discarded.`);
        battlefieldAffected = true;
      }
    }

    if (battlefieldAffected) {
      BattleService.recalculate(room);
    }

    const harmedTargets = modifications
      .filter((m) => m.strengthDelta < 0 || m.toughnessDelta < 0)
      .map((m) => appliedTargets.find((t) => t.card.id === m.cardId))
      .filter((t) => t && t.owner?.sessionId !== player.sessionId);
    this._emitZeroToughnessTriggers(room, [...nonBattleZeroToughness, ...battleZeroToughness], sourceCard);
    this._emitHarmedTriggers(room, harmedTargets.map((t) => t.card), sourceCard);

    const snapshot = {
      action: AST_ACTIONS.MODIFY_STATS,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      modifications,
      movedCards: defeatedDiscards,
      discardedCards: defeatedDiscards,
    };
    if (attachmentChanges.length > 0) snapshot.attachmentChanges = attachmentChanges;
    if (allReplacementSnapshots.length > 0) snapshot.replacementSnapshots = allReplacementSnapshots;

    return {
      success: true,
      snapshot,
      logEntry: logEntries.join(" "),
    };
  }

  /** @private */
  static _recordPartialModifySnapshot(room, player, item, modifications, defeatedDiscards, attachmentChanges, replacementSnapshots) {
    if (!(room._undoTxStack?.length > 0)) return;
    const { ChronicleRollbackService } = require("../../services/ChronicleRollbackService");
    const partialSnap = {
      action: AST_ACTIONS.MODIFY_STATS,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      modifications,
      movedCards: defeatedDiscards,
      discardedCards: defeatedDiscards,
    };
    if (attachmentChanges.length > 0) partialSnap.attachmentChanges = attachmentChanges;
    if (replacementSnapshots.length > 0) partialSnap.replacementSnapshots = replacementSnapshots;
    ChronicleRollbackService.recordPartialSnapshot(room, partialSnap);
  }

  /** @private */
  static _emitZeroToughnessTriggers(room, entries, sourceCard) {
    if (!entries || entries.length === 0) return;
    const { AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
    const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
    for (const { card, wasInBattle } of entries) {
      if (!card) continue;
      const ctx = { subjectCard: card, triggerSourceCard: sourceCard || null, extraSourceCards: [card] };
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_ZERO_TOUGHNESS, ctx);
      if (wasInBattle) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_DEFEATED, ctx);
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_REMOVED_FROM_BATTLE, ctx);
      }
    }
  }

  /** @private */
  static _emitHarmedTriggers(room, cards, sourceCard) {
    if (!cards || cards.length === 0) return;
    const { AST_TRIGGER_EVENTS } = require("../../../../shared/astConstants");
    const { TriggeredEffectService } = require("../../services/TriggeredEffectService");
    for (const card of cards) {
      if (!card) continue;
      TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_HARMED, {
        subjectCard: card,
        triggerSourceCard: sourceCard || null,
        extraSourceCards: [card],
      });
    }
  }

  /**
   * Captures a pre-discard snapshot and moves a zero-toughness character (and attached cards) to Discard.
   *
   * @private
   * @param {import('../../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} card Defeated character card.
   * @param {object} owner Controlling player fallback.
   * @param {Array<object>} [outAttachmentChanges=[]] Attachment reversal accumulator.
   * @returns {Array<object>} Movement snapshot descriptors.
   */
  static _discardDefeatedCard(room, card, owner, outAttachmentChanges = []) {
    if (!card) return [];
    const fromZone = card.zone;
    const previousControllerId = card.controllerId || owner?.sessionId;
    const currentCollection = getZoneCollection(owner, room.state, fromZone);
    const fromIndex = currentCollection?.findIndex
      ? currentCollection.findIndex((c) => c.id === card.id)
      : -1;
    const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, owner, fromIndex);
    const attachedCards = AttachedCardService.collectAttachedCards(room, card.id);

    const trueOwnerId = card.originalOwnerId || card.ownerId;
    const trueOwner = (trueOwnerId && room.state.players.get(trueOwnerId)) || owner;
    const result = moveCard(
      trueOwner,
      room.state,
      room.cardLookup,
      fromZone,
      ZONES.DISCARD,
      card.id,
      1,
      {},
      "",
      "",
      { isAbilityAction: true }
    );
    const movedOrDiverted =
      (result?.movedCards && result.movedCards[0]) ||
      (result?.divertedCards && result.divertedCards[0]);

    const descriptors = [
      {
        cardId: card.id,
        name: card.Name,
        fromZone,
        toZone: movedOrDiverted?.zone || ZONES.DISCARD,
        ownerId: trueOwner?.sessionId || previousControllerId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
      },
    ];

    if (movedOrDiverted && attachedCards.length > 0) {
      const followRes = AttachedCardService.handleMovedHost(room, movedOrDiverted, {
        toZone: ZONES.DISCARD,
        destPlayer: trueOwner,
        action: AST_ACTIONS.DISCARD,
        attachedCards,
      });
      descriptors.push(...followRes.movedDescriptors);
      outAttachmentChanges.push(...followRes.attachmentChanges);
    }

    return descriptors;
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
  static _resolveTargets(room, actingPlayer, targetDef, sourceCard, options, extraCtx = {}) {
    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const owner = room.state.players.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner }];
    }

    let explicitIds = options.targetCardIds || [];
    if (
      explicitIds.length === 0 &&
      targetDef.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET &&
      extraCtx.previousSnapshot?.movedCards
    ) {
      explicitIds = extraCtx.previousSnapshot.movedCards.map((c) => c.cardId);
    }

    if (explicitIds.length > 0) {
      const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
      const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
      const effectiveScope = hasAnyOf
        ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY)
        : (targetDef.scope || AST_SCOPES.IN_PLAY);
      const allowedZones = new Set(
        TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.MODIFY_STATS, targetDef)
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
          actorCard: extraCtx.actorCard,
          actionType: AST_ACTIONS.MODIFY_STATS,
          strengthDelta: extraCtx.strengthDelta,
          toughnessDelta: extraCtx.toughnessDelta,
          previousSnapshot: extraCtx.previousSnapshot,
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
      {
        room,
        sourceCard,
        actorCard: extraCtx.actorCard,
        actionType: AST_ACTIONS.MODIFY_STATS,
        strengthDelta: extraCtx.strengthDelta,
        toughnessDelta: extraCtx.toughnessDelta,
        previousSnapshot: extraCtx.previousSnapshot,
        options,
      }
    );

    const candidates = [];
    const parsedCount = parseTargetCount(targetDef, undefined, {
      room,
      player: actingPlayer,
      sourceCard,
      eligibleCount: eligible.eligibleCardIds.length,
      previousSnapshot: extraCtx.previousSnapshot,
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

module.exports = { ModifyNumbersHandler };

// server/src/ast/handlers/PlayHandler.js
const cardService = require("../../services/cardService");
const { moveCard, getZoneCollection } = cardService;
const { MoveCardSnapshotHelper } = require("../../commands/MoveCardSnapshotHelper");
const { ZONES } = require("../../../../shared/zones");
const { CARD_TYPES, ALIGNMENTS } = require("../../../../shared/card-constants");
const { AST_ACTIONS, AST_MESSAGES, AST_SCOPES, AST_SELECTION_MODES } = require("../../../../shared/astConstants");
const { CardRepository } = require("../../../../shared/CardRepository");
const { matchesCardType } = require("../../../../shared/cardHierarchy");
const { SelectorComposer } = require("../../../../shared/rules/SelectorComposer");
const { SideAttributeEvaluator } = require("../../../../shared/rules/SideAttributeEvaluator");
const { CombatRules } = require("../../../../shared/rules/CombatRules");
const { TargetSelectionService } = require("../TargetSelectionService");
const { parseTargetCount } = require("../TargetCountResolver");
const { SpecialTargetingRules } = require("../SpecialTargetingRules");
const { ContextScopeHelper } = require("../ContextScopeHelper");
const { PlayLegalityHelper } = require("../PlayLegalityHelper");
const { BattleCharacterClassifier } = require("../../services/BattleCharacterClassifier");
const { BattleService } = require("../../services/BattleService");
const { ActionTelegraphService } = require("../../services/ActionTelegraphService");
const { PhasePlayTracker } = require("../../services/PhasePlayTracker");
const { SearchTracker } = require("../../services/SearchTracker");
const { RestrictService } = require("../../services/RestrictService");
const { formatCardLink } = require("../../utils/gameLogFormatter");
const logger = require("../../utils/logger");

const NON_PLAY_ZONES = new Set([
  ZONES.HAND,
  ZONES.DECK,
  ZONES.RESERVE,
  ZONES.DISCARD,
  ZONES.BANISH,
]);

/**
 * Handler for AST `play` abilities (REG v11.1.0 S. 61, 117; Rulebook S. 16, 21).
 * Validates play legality via PlayLegalityHelper, moves cards into Battle/Territory,
 * shuffles searched decks, and triggers played abilities per game rules.
 */
class PlayHandler {
  /**
   * Executes a `play` AST effect step.
   *
   * @param {object} context Execution context.
   * @returns {{ success: boolean, snapshot: object, logEntry?: string, error?: string }} Execution result.
   */
  static execute(context) {
    const { room, player, effect, item, options = {}, previousSnapshot = null } = context;
    if (!room || !player) {
      return { success: false, snapshot: null, error: "Missing context" };
    }

    const targetDef = effect?.target || {};
    const sourceCard = item?.cardId ? room.cardLookup?.get(item.cardId) : null;
    const actorCard = options.actorCard || context.actorCard || null;
    const countInfo = parseTargetCount(targetDef, effect?.count, {
      room,
      player,
      sourceCard,
      previousSnapshot,
      options,
    });

    const targets = this._resolveTargets(
      room,
      player,
      targetDef,
      effect,
      options,
      countInfo,
      sourceCard,
      previousSnapshot,
      actorCard,
      context
    );

    const searchSeq = SearchTracker.isImplicitSearchTarget(targetDef, effect)
      ? SearchTracker.recordSearch(room, player.sessionId, {
          sourceCardId: item?.cardId,
          action: AST_ACTIONS.PLAY,
          searchedZones: targetDef.scope || [],
        })
      : 0;

    if (targets.length === 0) {
      logger.info("[PlayHandler] No legal playable targets found.");
      return {
        success: true,
        snapshot: {
          action: AST_ACTIONS.PLAY,
          timestamp: Date.now(),
          playerId: player.sessionId,
          cardId: item?.cardId || "",
          movedCards: [],
          playedCards: [],
          deckOrderSnapshots: [],
          ...(searchSeq ? { searchSeqs: [searchSeq] } : {}),
        },
        logEntry: `${player.name} finds no eligible card to play.`,
      };
    }

    // Resolve multi-side inGameType / inGameAlignment (or prompt player if effect allows multiple concrete types)
    const resolvedTargets = [];
    for (const entry of targets) {
      const { card, owner } = entry;
      let { toZone } = entry;
      const destPlayer = PlayLegalityHelper.resolveDestinationPlayer(room, player, card, effect, toZone);
      const sideRes = this._resolveMultiSidePlayChoice(
        card,
        targetDef,
        effect,
        toZone,
        room,
        destPlayer,
        options
      );
      if (sideRes.needsPrompt) {
        const client = room.clients?.find?.((c) => c.sessionId === player.sessionId);
        if (item && client && typeof client.send === "function") {
          item._pendingPlayTypeSelection = {
            cardId: card.id,
            options: sideRes.choices,
            resumeOptions: {
              ...options,
              targetCardIds: targets.map((t) => t.card.id),
              playTypeSelectionByCardId: { ...(options.playTypeSelectionByCardId || {}) },
            },
          };
          client.send(AST_MESSAGES.REQUEST_OPTIONAL_ABILITY, {
            abilityId: "",
            itemId: item.id,
            cardId: card.id,
            cardTitle: card.Name || "Card",
            promptText: `Choose how to play ${card.Name || "this card"}:`,
            action: "choose",
            allowDecline: false,
            choices: sideRes.choices.map((opt) => ({
              abilityId: `play_type:${opt.inGameType}|${opt.inGameAlignment || ""}`,
              label: opt.label,
              disabled: false,
            })),
          });
          return { success: true, awaitingConfirmation: true };
        }
      }
      const chosenSide = sideRes.resolved || (sideRes.choices?.[0] || null);
      const resolvedInGameType = chosenSide?.inGameType || card.inGameType || "";
      const resolvedInGameAlignment = chosenSide?.inGameAlignment || card.inGameAlignment || "";
      if (resolvedInGameType) {
        const projectedCard = Object.assign(Object.create(card), {
          inGameType: resolvedInGameType,
          inGameAlignment: resolvedInGameAlignment,
        });
        toZone = PlayLegalityHelper.resolvePlayDestination(projectedCard, effect, room, player);
      }
      resolvedTargets.push({
        card,
        owner,
        toZone,
        destPlayer: PlayLegalityHelper.resolveDestinationPlayer(room, player, card, effect, toZone),
        inGameType: resolvedInGameType,
        inGameAlignment: resolvedInGameAlignment,
      });
    }

    // Snapshot searched decks BEFORE moving cards out of them so Undo restores exact pre-play deck order.
    const deckOwnersToShuffle = new Map();
    const deckOrderSnapshots = [];
    for (const { card, owner } of resolvedTargets) {
      if (card.zone === ZONES.DECK) {
        const deckOwnerId = card.originalOwnerId || card.ownerId || owner?.sessionId;
        const deckOwner = (deckOwnerId && room.state.players?.get(deckOwnerId)) || owner;
        if (deckOwner && !deckOwnersToShuffle.has(deckOwner.sessionId)) {
          deckOwnersToShuffle.set(deckOwner.sessionId, deckOwner);
          deckOrderSnapshots.push({
            playerId: deckOwner.sessionId,
            zone: ZONES.DECK,
            previousCardIds: Array.from(deckOwner[ZONES.DECK] || []).map((c) => c.id),
          });
        }
      }
    }

    const movedCards = [];
    const playedCards = [];
    const battlePlayedCards = [];
    const dominantPlayedCards = [];
    const territoryPlayedCards = [];
    const battleEntryIds = [];
    const phasePlaySeqs = [];
    const logNames = [];
    const trackedEnhByPlayer = new Map();
    const trackedTcEnhByPlayer = new Map();

    for (const { card, owner, toZone, destPlayer, inGameType: preType, inGameAlignment: preAlign } of resolvedTargets) {
      const fromZone = card.zone;
      const previousControllerId = card.controllerId || owner?.sessionId || player.sessionId;
      const prevOwner = room.state.players?.get(previousControllerId) || owner || player;
      const coll = getZoneCollection(prevOwner, room.state, fromZone);
      const fromIndex = coll?.findIndex ? coll.findIndex((c) => c.id === card.id) : -1;
      const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, prevOwner, fromIndex);

      let inGameType = preType || card.inGameType || "";
      let inGameAlignment = preAlign || card.inGameAlignment || "";
      if (toZone === ZONES.BATTLEFIELD && !inGameType && !inGameAlignment) {
        const isAttacker = destPlayer.sessionId === room.state?.activePlayer;
        if (BattleCharacterClassifier.isHero(card) && BattleCharacterClassifier.isEvilCharacter(card)) {
          inGameType = isAttacker ? CARD_TYPES.HERO : CARD_TYPES.EVIL_CHARACTER;
          inGameAlignment = isAttacker ? ALIGNMENTS.GOOD : ALIGNMENTS.EVIL;
        } else if (
          Array.isArray(card.sides) &&
          card.sides.length > 1 &&
          (BattleCharacterClassifier.isGoodEnhancement(card) || BattleCharacterClassifier.isEvilEnhancement(card))
        ) {
          const targetAlign = isAttacker ? ALIGNMENTS.GOOD.toLowerCase() : ALIGNMENTS.EVIL.toLowerCase();
          const matchingSide = card.sides.find((s) => {
            if (!s) return false;
            const sAlign = String(s.Alignment || "").toLowerCase();
            return sAlign.includes(targetAlign);
          });
          if (matchingSide) {
            inGameType = matchingSide.Type || "";
            inGameAlignment = matchingSide.Alignment || "";
          }
        }
      }

      const moveRes = moveCard(
        destPlayer,
        room.state,
        room.cardLookup,
        fromZone,
        toZone,
        card.id,
        1,
        { targetPlayerId: destPlayer.sessionId },
        inGameType,
        inGameAlignment,
        { isAbilityAction: true, battleEntryEffect: AST_ACTIONS.PLAY }
      );

      if (!moveRes?.movedCards || moveRes.movedCards.length === 0) {
        logger.warn(`[PlayHandler] Failed to play '${card.Name}': ${moveRes?.error || "move rejected"}`);
        continue;
      }

      const actualCard = moveRes.movedCards[0];
      actualCard.isFaceDown = false;
      actualCard.isFaceUp = true;

      const seq = PhasePlayTracker.recordCardPlayed(room, actualCard, destPlayer.sessionId, {
        fromZone,
        toZone: actualCard.zone || toZone,
      });
      if (seq) phasePlaySeqs.push(seq);
      RestrictService.recordActionUsage(room, {
        action: AST_ACTIONS.PLAY,
        playerId: destPlayer.sessionId,
        card: actualCard,
        fromZone,
        toZone: actualCard.zone || toZone,
      });

      const finalZone = actualCard.zone || toZone;
      if (BattleCharacterClassifier.isGoodEnhancement(actualCard) || BattleCharacterClassifier.isEvilEnhancement(actualCard)) {
        trackedEnhByPlayer.set(
          destPlayer.sessionId,
          (trackedEnhByPlayer.get(destPlayer.sessionId) || 0) + 1
        );
        const cls = String(actualCard.Class || actualCard.Classes || "").toLowerCase();
        if (finalZone === ZONES.TERRITORY && cls.includes("territory") && !cls.includes("weapon")) {
          trackedTcEnhByPlayer.set(
            destPlayer.sessionId,
            (trackedTcEnhByPlayer.get(destPlayer.sessionId) || 0) + 1
          );
        }
      }

      if (finalZone === ZONES.BATTLEFIELD) {
        const entryRec = BattleService.recordCharacterEnteredBattle(
          room,
          destPlayer,
          actualCard,
          fromZone,
          ZONES.BATTLEFIELD,
          AST_ACTIONS.PLAY
        );
        if (entryRec?.entryId) battleEntryIds.push(entryRec.entryId);
        battlePlayedCards.push({ card: actualCard, fromZone, destPlayer });
      } else if (CombatRules.isDominant(actualCard) && !NON_PLAY_ZONES.has(finalZone)) {
        dominantPlayedCards.push({ card: actualCard, fromZone, toZone: finalZone, destPlayer });
      } else if (finalZone === ZONES.TERRITORY || finalZone === ZONES.SET_ASIDE) {
        territoryPlayedCards.push({ card: actualCard, fromZone, toZone: finalZone, destPlayer });
      }

      movedCards.push({
        cardId: actualCard.id,
        name: actualCard.Name,
        fromZone,
        toZone: finalZone,
        ownerId: destPlayer.sessionId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
      });
      playedCards.push({ cardId: actualCard.id, fromZone, toZone: finalZone });
      logNames.push(formatCardLink(actualCard));
    }

    if (trackedEnhByPlayer.size > 0) {
      if (!room._turnPlayedEnhancements) room._turnPlayedEnhancements = {};
      for (const [pid, delta] of trackedEnhByPlayer.entries()) {
        room._turnPlayedEnhancements[pid] = (room._turnPlayedEnhancements[pid] || 0) + delta;
      }
    }
    if (trackedTcEnhByPlayer.size > 0 && room.state) {
      if (!room.state._turnPlayedTerritoryEnhancements) room.state._turnPlayedTerritoryEnhancements = {};
      for (const [pid, delta] of trackedTcEnhByPlayer.entries()) {
        room.state._turnPlayedTerritoryEnhancements[pid] =
          (room.state._turnPlayedTerritoryEnhancements[pid] || 0) + delta;
      }
    }

    for (const deckOwner of deckOwnersToShuffle.values()) {
      cardService.shuffle(deckOwner[ZONES.DECK]);
    }

    if (movedCards.length > 0) {
      ActionTelegraphService.send(room, {
        sourceCardId: sourceCard?.id || item?.cardId,
        targetCardIds: movedCards.map((m) => m.cardId),
        action: AST_ACTIONS.PLAY,
        durationMs: 500,
      });
    }

    this._triggerPlayedAbilities(room, player, battlePlayedCards, dominantPlayedCards, territoryPlayedCards, sourceCard);
    BattleService.syncBattleTypeOnLostSoulMove(room, movedCards);

    const snapshot = {
      action: AST_ACTIONS.PLAY,
      timestamp: Date.now(),
      playerId: player.sessionId,
      cardId: item?.cardId || "",
      movedCards,
      playedCards,
      deckOrderSnapshots,
    };
    if (battleEntryIds.length > 0) snapshot.battleEntryIds = battleEntryIds;
    if (phasePlaySeqs.length > 0) snapshot.phasePlaySeqs = phasePlaySeqs;
    if (searchSeq) snapshot.searchSeqs = [searchSeq];

    return {
      success: true,
      snapshot,
      logEntry: logNames.length > 0
        ? `${player.name} plays ${logNames.join(", ")}.`
        : `${player.name} could not play any selected card.`,
    };
  }

  /**
   * Resolves the concrete `inGameType` / `inGameAlignment` for a multi-side card played via AST `play`.
   * Automatically locks onto the required type when `targetDef.target_type` narrows it to a single
   * concrete side (e.g. `Sychar (GoC)` played as `"Fortress"` by *The Resurrection*), or signals
   * `needsPrompt: true` when multiple concrete playable types remain legal.
   *
   * @private
   */
  static _resolveMultiSidePlayChoice(card, targetDef, effect, toZone, room, destPlayer, options = {}) {
    if (!card || card.inGameType) {
      return { resolved: null, choices: [], needsPrompt: false };
    }

    const preSelected = options?.playTypeSelectionByCardId?.[card.id];
    if (preSelected?.inGameType) {
      return {
        resolved: {
          inGameType: preSelected.inGameType,
          inGameAlignment: preSelected.inGameAlignment || card.Alignment || "",
          label: preSelected.inGameType,
        },
        choices: [],
        needsPrompt: false,
      };
    }

    let rawSides = Array.isArray(card.sides) && card.sides.length > 0 ? card.sides : null;
    if (!rawSides && card.templateId) {
      const repoCard = CardRepository.getById(card.templateId) || CardRepository.get(card.templateId);
      if (Array.isArray(repoCard?.sides) && repoCard.sides.length > 0) {
        rawSides = repoCard.sides;
      }
    }

    const rawTypeTokens = Array.isArray(card.Type)
      ? card.Type.map((t) => String(t || "").trim()).filter(Boolean)
      : String(card.Type || "")
          .split("/")
          .map((t) => t.trim())
          .filter(Boolean);
    const hasCityType = SideAttributeEvaluator.isCityCard(card);
    const isMultiSide =
      (Array.isArray(rawSides) && rawSides.length > 1) ||
      rawTypeTokens.length > 1 ||
      hasCityType;

    if (!isMultiSide) {
      return { resolved: null, choices: [], needsPrompt: false };
    }

    const concreteOptions = [];
    const pushOption = (inGameType, inGameAlignment) => {
      if (!inGameType || String(inGameType).trim().toLowerCase() === "city") return;
      const normAlign = String(inGameAlignment || "").trim();
      if (
        !concreteOptions.some(
          (o) =>
            o.inGameType.toLowerCase() === inGameType.toLowerCase() &&
            o.inGameAlignment.toLowerCase() === normAlign.toLowerCase()
        )
      ) {
        const label =
          normAlign &&
          (inGameType === CARD_TYPES.DOMINANT || inGameType === CARD_TYPES.FORTRESS) &&
          normAlign.toLowerCase() !== "neutral"
            ? `${normAlign} ${inGameType}`
            : inGameType;
        concreteOptions.push({ inGameType, inGameAlignment: normAlign, label });
      }
    };

    const sideEntries = Array.isArray(rawSides) && rawSides.length > 0
      ? rawSides
      : rawTypeTokens.map((t) => ({ Type: t, Alignment: card.Alignment || "" }));

    for (const side of sideEntries) {
      const sType = String(side?.Type || "").trim();
      const sAlign = String(side?.Alignment || card.Alignment || "").trim();
      const sTypeLower = sType.toLowerCase();
      if (!sTypeLower) continue;
      if (sTypeLower === "city") {
        for (const playableCityType of SideAttributeEvaluator.getPlayableCityTypes()) {
          pushOption(playableCityType, sAlign || "Neutral");
        }
      } else if (
        (sTypeLower === "covenant" || sTypeLower === "curse") &&
        toZone !== ZONES.BATTLEFIELD
      ) {
        pushOption(CARD_TYPES.ARTIFACT, sAlign);
      } else {
        pushOption(sType, sAlign);
      }
    }

    if (concreteOptions.length <= 1) {
      return {
        resolved: concreteOptions[0] || null,
        choices: concreteOptions,
        needsPrompt: false,
      };
    }

    let filtered = concreteOptions;
    const reqType = String(targetDef?.target_type || "").toLowerCase().trim();
    if (reqType && reqType !== "card" && reqType !== "any" && reqType !== "all") {
      const byType = filtered.filter((opt) => matchesCardType(opt.inGameType, reqType));
      if (byType.length > 0) filtered = byType;
    }

    if (filtered.length > 1 && targetDef?.alignment) {
      const reqAlign = String(targetDef.alignment).toLowerCase().trim();
      const byAlign = filtered.filter((opt) =>
        opt.inGameAlignment.toLowerCase().includes(reqAlign)
      );
      if (byAlign.length > 0) filtered = byAlign;
    }

    if (filtered.length > 1 && toZone === ZONES.BATTLEFIELD && destPlayer) {
      const isAttacker = destPlayer.sessionId === room?.state?.activePlayer;
      const roleAlign = isAttacker ? ALIGNMENTS.GOOD.toLowerCase() : ALIGNMENTS.EVIL.toLowerCase();
      const byRole = filtered.filter((opt) =>
        opt.inGameAlignment.toLowerCase().includes(roleAlign)
      );
      if (byRole.length > 0) filtered = byRole;
    }

    if (filtered.length === 1) {
      return { resolved: filtered[0], choices: filtered, needsPrompt: false };
    }

    return { resolved: null, choices: filtered, needsPrompt: true };
  }

  /** @private */
  static _triggerPlayedAbilities(room, player, battlePlayedCards, dominantPlayedCards, territoryPlayedCards, sourceCard = null) {
    const { BattleTriggerService } = require("../../services/BattleTriggerService");
    if (battlePlayedCards.length > 0) {
      for (const entry of battlePlayedCards) {
        BattleService.onCardEnteredBattle(room, entry.destPlayer || player, entry.card, ZONES.BATTLEFIELD, {
          fromZone: entry.fromZone,
          viaEffect: AST_ACTIONS.PLAY,
          entryAlreadyRecorded: true,
          deferTriggerEvents: true,
        });
      }
      const battleByOwner = new Map();
      for (const entry of battlePlayedCards) {
        const owner = entry.destPlayer || player;
        if (!battleByOwner.has(owner.sessionId)) battleByOwner.set(owner.sessionId, { owner, entries: [] });
        battleByOwner.get(owner.sessionId).entries.push(entry);
      }
      for (const { owner, entries } of battleByOwner.values()) {
        BattleTriggerService.onCardEnteredBattlefield(
          room,
          owner,
          entries.map((b) => b.card),
          { from: entries[0].fromZone, to: ZONES.BATTLEFIELD }
        );
      }
    }
    for (const { card, fromZone, toZone, destPlayer } of dominantPlayedCards) {
      BattleTriggerService.onDominantPlayed(room, destPlayer || player, card, { from: fromZone, to: toZone });
    }
    if (territoryPlayedCards.length > 0) {
      const { TerritoryPlayTriggerService } = require("../../services/TerritoryPlayTriggerService");
      const terrByOwner = new Map();
      for (const entry of territoryPlayedCards) {
        const owner = entry.destPlayer || player;
        const zone = entry.toZone === ZONES.SET_ASIDE ? ZONES.SET_ASIDE : ZONES.TERRITORY;
        const key = `${owner.sessionId}:${zone}`;
        if (!terrByOwner.has(key)) terrByOwner.set(key, { owner, zone, cards: [] });
        terrByOwner.get(key).cards.push(entry.card);
      }
      for (const { owner, zone, cards } of terrByOwner.values()) {
        TerritoryPlayTriggerService.emitTerritoryPlayTriggers(room, owner, cards, {
          triggerSourceCard: sourceCard,
          toZone: zone,
        });
      }
    }
  }

  /** @private */
  static _resolveTargets(room, actingPlayer, targetDef, effect, options, countInfo, sourceCard, previousSnapshot, actorCard, context) {
    const count = typeof countInfo === "number" ? countInfo : countInfo.count;
    const hasDynamic = Boolean(typeof countInfo === "object" && countInfo?.hasDynamic);

    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && sourceCard) {
      if (!SpecialTargetingRules.matchesSelfTarget(sourceCard, targetDef)) return [];
      const toZone = PlayLegalityHelper.resolvePlayDestination(sourceCard, effect, room, actingPlayer);
      const destPlayer = PlayLegalityHelper.resolveDestinationPlayer(room, actingPlayer, sourceCard, effect, toZone);
      if (!PlayLegalityHelper.validatePlayLegality(sourceCard, toZone, room, destPlayer, { fromZone: sourceCard.zone, sourceCard, allowSelfPlay: true }).valid) {
        return [];
      }
      const owner = room.state.players?.get(sourceCard.controllerId || sourceCard.ownerId) || actingPlayer;
      return [{ card: sourceCard, owner, toZone }];
    }

    const { explicitIds, abortedEmptyContext } = ContextScopeHelper.resolveScopedExplicitIds(targetDef, options, {
      previousSnapshot,
      stepSnapshots: context?.stepSnapshots,
      accumulatedSnapshots: context?.accumulatedSnapshots,
    });
    if (abortedEmptyContext) return [];

    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const zoneOwner = hasAnyOf ? SelectorComposer.resolveScanZoneOwner(targetDef) : (targetDef.zone_owner || "controller");
    const playersToScan = TargetSelectionService._getPlayersToScan(room, actingPlayer, zoneOwner);
    const effectiveScope = hasAnyOf
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.HAND)
      : (targetDef.scope || [AST_SCOPES.HAND]);
    const zoneNames = ContextScopeHelper.resolveContextZones(
      room,
      explicitIds,
      TargetSelectionService.resolveZonesForAction(effectiveScope, AST_ACTIONS.PLAY, targetDef),
      targetDef,
      previousSnapshot
    );

    const candidates = [];
    for (const p of playersToScan) {
      for (const zName of zoneNames) {
        const zoneCards = TargetSelectionService.getLogicalZoneCards(room, p, zName);
        for (const card of zoneCards) {
          if (explicitIds.length > 0 && !explicitIds.includes(card.id)) continue;
          const filterCtx = {
            room,
            actingPlayer,
            sourceCard,
            actorCard,
            actionType: AST_ACTIONS.PLAY,
            candidateZone: zName,
            candidateOwnerId: p.sessionId,
            previousSnapshot,
          };
          if (!TargetSelectionService.matchesFilter(card, targetDef, filterCtx)) continue;
          const toZone = PlayLegalityHelper.resolvePlayDestination(card, effect, room, actingPlayer);
          const destPlayer = PlayLegalityHelper.resolveDestinationPlayer(room, actingPlayer, card, effect, toZone);
          if (!PlayLegalityHelper.validatePlayLegality(card, toZone, room, destPlayer, { fromZone: zName, sourceCard }).valid) continue;
          candidates.push({ card, owner: p, toZone });
          if (!hasDynamic && explicitIds.length === 0 && candidates.length >= count) {
            return candidates;
          }
        }
      }
    }

    if (hasDynamic && explicitIds.length === 0) {
      const resolved = parseTargetCount(targetDef, undefined, {
        room,
        player: actingPlayer,
        sourceCard,
        eligibleCount: candidates.length,
        previousSnapshot,
        options,
      });
      return candidates.slice(0, resolved.count);
    }

    return explicitIds.length > 0 ? candidates : candidates.slice(0, count);
  }
}

module.exports = { PlayHandler };

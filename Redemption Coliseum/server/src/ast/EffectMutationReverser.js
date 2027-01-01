// server/src/ast/EffectMutationReverser.js
const {
  restoreCardAtIndex,
  getZoneCollection,
  replaceArraySchemaOrder,
} = require("../services/cardService");
const { ZONES } = require("../../../shared/zones");
const { AST_ACTIONS, AST_DIRECTIONAL_FILTER_ACTIONS } = require("../../../shared/astConstants");

const BATTLE_ENTRY_ACTIONS = new Set([
  AST_ACTIONS.PLAY,
  AST_ACTIONS.ADD_TO_BATTLE,
  AST_ACTIONS.BAND,
  AST_ACTIONS.PRESENT,
  AST_ACTIONS.CHOOSE_OPPONENT,
]);
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const { MoveCardSnapshotHelper } = require("../commands/MoveCardSnapshotHelper");
const { EffectMutationReapplier } = require("./EffectMutationReapplier");
const { formatCardLink } = require("../utils/gameLogFormatter");

/**
 * Pure mutation reversal utility for AST execution snapshots.
 * Supports strict player Undo rollbacks and REG-compliant selective reversal
 * (e.g. Negate/Interrupt skipping cards that left the target zone or diverted Lost Souls).
 */
class EffectMutationReverser {
  /**
   * Extracts unified card movements from a MutationSnapshot.
   * Supports generic `movedCards` as well as legacy DRAW and DISCARD snapshot schemas.
   *
   * @param {object} snapshot Mutation snapshot.
   * @param {object} [defaultPlayer] Fallback acting player.
   * @returns {Array<object>} Ordered movement descriptors.
   */
  static extractMovements(snapshot, defaultPlayer = null) {
    if (!snapshot) return [];
    if (Array.isArray(snapshot.movedCards) && snapshot.movedCards.length > 0) {
      return snapshot.movedCards;
    }

    const movements = [];
    const fallbackOwnerId = snapshot.playerId || defaultPlayer?.sessionId || "";

    if (snapshot.action === AST_ACTIONS.DRAW) {
      for (const cardId of snapshot.movedCardIds || []) {
        movements.push({
          cardId,
          fromZone: ZONES.DECK,
          toZone: snapshot.toZone || ZONES.HAND,
          ownerId: fallbackOwnerId,
          wasLostSoulDiversion: false,
        });
      }
      for (const cardId of snapshot.divertedCardIds || []) {
        movements.push({
          cardId,
          fromZone: ZONES.DECK,
          toZone: ZONES.LAND_OF_BONDAGE,
          ownerId: fallbackOwnerId,
          wasLostSoulDiversion: true,
        });
      }
    } else if (snapshot.action === AST_ACTIONS.DISCARD) {
      for (const entry of snapshot.discardedCards || []) {
        movements.push({
          ...entry,
          fromZone: entry.fromZone || ZONES.TERRITORY,
          toZone: entry.toZone || ZONES.DISCARD,
          ownerId: entry.ownerId || fallbackOwnerId,
        });
      }
    }
    return movements;
  }

  /**
   * Checks whether a snapshot matches optional ability-action inclusion/exclusion filters
   * (REG Interrupt/Negate partial effect filtering: `ability_target_actions` / `exclude_ability_actions`).
   *
   * @param {object} snapshot Mutation snapshot.
   * @param {object|null} [actionFilter=null] Optional `{ abilityTargetActions, excludeAbilityActions }`.
   * @returns {boolean} True when snapshot should be affected by reversal.
   */
  static matchesActionFilter(snapshot, actionFilter = null) {
    if (!actionFilter || !snapshot) return true;
    const action = String(snapshot.action || "").toLowerCase().trim();
    const include = Array.isArray(actionFilter.abilityTargetActions)
      ? actionFilter.abilityTargetActions.map((a) => String(a || "").toLowerCase().trim()).filter(Boolean)
      : [];
    const exclude = Array.isArray(actionFilter.excludeAbilityActions)
      ? actionFilter.excludeAbilityActions.map((a) => String(a || "").toLowerCase().trim()).filter(Boolean)
      : [];

    const matchesList = (list) => {
      if (list.includes(action)) return true;
      if (action === AST_ACTIONS.MODIFY_STATS && Array.isArray(snapshot.modifications)) {
        const hasInc = snapshot.modifications.some((m) => (m.strengthDelta || 0) > 0 || (m.toughnessDelta || 0) > 0);
        const hasDec = snapshot.modifications.some((m) => (m.strengthDelta || 0) < 0 || (m.toughnessDelta || 0) < 0);
        if (hasInc && list.includes(AST_DIRECTIONAL_FILTER_ACTIONS.INCREASE)) return true;
        if (hasDec && list.includes(AST_DIRECTIONAL_FILTER_ACTIONS.DECREASE)) return true;
      }
      return false;
    };

    if (include.length > 0 && !matchesList(include)) return false;
    if (exclude.length > 0 && matchesList(exclude)) return false;
    return true;
  }

  /**
   * Reverses a single AST MutationSnapshot (movements, stat modifications, immunity/protection).
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} snapshot Captured pre-mutation snapshot.
   * @param {object} [actingPlayer] Acting player performing the rollback.
   * @param {object} [options={}] Reversal flags.
   * @param {boolean} [options.requireCurrentZoneMatch=false] REG rule: skip cards no longer in `toZone`.
   * @param {boolean} [options.skipDivertedLostSouls=false] REG rule: leave rule-diverted Lost Souls in LoB.
   * @param {boolean} [options.isUndo=true] Indicates player Undo context.
   * @returns {{
   *   reversedMovements: Array<{ cardOrName: any, fromZone: string, toZone: string, isOpponent: boolean }>,
   *   extraDetails: string[],
   *   battlefieldAffected: boolean
   * }}
   */
  static revertSnapshot(room, snapshot, actingPlayer = null, options = {}) {
    const emptyResult = {
      reversedMovements: [],
      extraDetails: [],
      battlefieldAffected: false,
      reactivateExecIds: [],
      removedSuppressionIds: [],
      abortedFrameIds: [],
      retriggerSiContexts: [],
      cancelRetriggeredSiContexts: [],
    };
    if (!room || !room.state || !snapshot) return emptyResult;

    const {
      requireCurrentZoneMatch = false,
      skipDivertedLostSouls = false,
      refundActivation = true,
      actionFilter = null,
      excludeCardIds = null,
      preserveBattlePresence = false,
    } = options;
    const excludeCardIdSet = Array.isArray(excludeCardIds) && excludeCardIds.length > 0 ? new Set(excludeCardIds) : null;

    if (actionFilter && !this.matchesActionFilter(snapshot, actionFilter)) {
      return emptyResult;
    }

    const reversedMovements = [];
    const extraDetails = [];
    const reactivateExecIds = [];
    const removedSuppressionIds = [];
    const abortedFrameIds = [];
    const retriggerSiContexts = [];
    const cancelRetriggeredSiContexts = [];
    let battlefieldAffected = false;

    // 1. Reverse card zone movements in reverse execution order
    const movements = this.extractMovements(snapshot, actingPlayer);
    const isBattleEntryStep = BATTLE_ENTRY_ACTIONS.has(String(snapshot.action || "").toLowerCase().trim());
    const touchedCollections = new Set();
    for (let i = movements.length - 1; i >= 0; i--) {
      const move = movements[i];
      if (!move || !move.cardId) continue;
      if (excludeCardIdSet && excludeCardIdSet.has(move.cardId)) continue;
      if (skipDivertedLostSouls && move.wasLostSoulDiversion) continue;
      if (preserveBattlePresence && isBattleEntryStep && move.toZone === ZONES.BATTLEFIELD) {
        move._revertedByLastRollback = false;
        continue;
      }

      const card = room.cardLookup?.get(move.cardId);
      if (!card) {
        move._revertedByLastRollback = false;
        continue;
      }
      if (requireCurrentZoneMatch && card.zone !== move.toZone) {
        move._revertedByLastRollback = false;
        continue;
      }
      move._revertedByLastRollback = true;

      const currentZone = card.zone || move.toZone;
      const currentCtrl =
        (card.controllerId && room.state.players?.get(card.controllerId)) || actingPlayer;
      const targetOwnerId =
        move.previousControllerId ||
        move.ownerId ||
        move.cardSnapshot?.controllerId ||
        actingPlayer?.sessionId;
      const owner = (targetOwnerId && room.state.players?.get(targetOwnerId)) || actingPlayer;

      let fromColl = null;
      try {
        fromColl = getZoneCollection(currentCtrl, room.state, currentZone);
      } catch (_e) {}
      const currentIndex = fromColl?.findIndex ? fromColl.findIndex((c) => c.id === card.id) : -1;
      if (!move._reapplyToZone) move._reapplyToZone = currentZone;
      if (move._reapplyToIndex === undefined) move._reapplyToIndex = currentIndex;
      if (!move._reapplyToControllerId) move._reapplyToControllerId = card.controllerId || currentCtrl?.sessionId || "";
      if (!move._reapplyToSnapshot) {
        move._reapplyToSnapshot = MoveCardSnapshotHelper.createSnapshot(card, currentZone, currentCtrl, currentIndex);
      }

      if (movements.length > 1) {
        if (fromColl) touchedCollections.add(fromColl);
        try {
          const toColl = getZoneCollection(owner, room.state, move.fromZone);
          if (toColl) touchedCollections.add(toColl);
        } catch (_e) {}
      }

      restoreCardAtIndex(
        owner,
        room.state,
        room.cardLookup,
        move.cardId,
        currentZone,
        move.fromZone,
        typeof move.fromIndex === "number" ? move.fromIndex : -1,
        move.cardSnapshot || null,
        { clearLostSoulActions: Boolean(move.wasLostSoulDiversion) }
      );

      if (move.fromZone === ZONES.BATTLEFIELD || move.toZone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }

      const isOwnerOpponent = Boolean(owner && actingPlayer && owner.sessionId !== actingPlayer.sessionId);
      reversedMovements.push({
        cardOrName: card || move,
        fromZone: move.toZone,
        toZone: move.fromZone,
        isOpponent: isOwnerOpponent,
      });
    }

    if (movements.length > 1) {
      for (const coll of touchedCollections) {
        if (typeof coll?.clear === "function") {
          replaceArraySchemaOrder(coll, Array.from(coll));
        }
      }
    }

    // 1b. Remove tokens created by `create a token` snapshots on Undo / Negate rollback
    const createdTokens = Array.isArray(snapshot.createdTokens) ? snapshot.createdTokens : [];
    for (let i = createdTokens.length - 1; i >= 0; i--) {
      const tok = createdTokens[i];
      if (!tok || !tok.cardId) continue;
      const tokCard = room.cardLookup?.get?.(tok.cardId);
      const tokZone = tokCard?.zone || tok.zone;
      const tokOwner = tok.ownerId ? room.state.players?.get?.(tok.ownerId) : actingPlayer;
      const tokColl = tokZone === ZONES.BATTLEFIELD ? room.state.battlefield : tokOwner?.[tokZone];
      if (tokColl && typeof tokColl.findIndex === "function") {
        const idx = tokColl.findIndex((c) => c && c.id === tok.cardId);
        if (idx !== -1) tokColl.splice(idx, 1);
      }
      room.cardLookup?.delete?.(tok.cardId);
      if (tokZone === ZONES.BATTLEFIELD) battlefieldAffected = true;
      extraDetails.push(`removed token ${tok.name || tok.cardId}`);
    }

    // 1c. Restore poison counter changes on Undo / Negate rollback
    const poisonChanges = Array.isArray(snapshot.poisonChanges) ? snapshot.poisonChanges : [];
    for (let i = poisonChanges.length - 1; i >= 0; i--) {
      const chg = poisonChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card || !card.counters) continue;
      if ((chg.previousValue || 0) <= 0) {
        card.counters.delete("poison");
      } else {
        card.counters.set("poison", chg.previousValue);
      }
      if (chg.prevIsPoisoned !== undefined) card.isPoisoned = Boolean(chg.prevIsPoisoned);
      extraDetails.push(`restored poison counter on ${card.Name || card.id}`);
    }

    // 1d. Restore disease counter changes on Undo / Negate rollback
    const diseaseChanges = Array.isArray(snapshot.diseaseChanges) ? snapshot.diseaseChanges : [];
    for (let i = diseaseChanges.length - 1; i >= 0; i--) {
      const chg = diseaseChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card || !card.counters) continue;
      if ((chg.previousValue || 0) <= 0) {
        if (typeof card.counters.delete === "function") card.counters.delete("disease");
        else delete card.counters.disease;
      } else if (typeof card.counters.set === "function") {
        card.counters.set("disease", chg.previousValue);
      } else {
        card.counters.disease = chg.previousValue;
      }
      if (chg.prevIsDiseased !== undefined) card.isDiseased = Boolean(chg.prevIsDiseased);
      extraDetails.push(`restored disease counter on ${card.Name || card.id}`);
    }

    // 1e. Restore paralyze counter and status changes on Undo / Negate rollback
    const paralyzeChanges = Array.isArray(snapshot.paralyzeChanges) ? snapshot.paralyzeChanges : [];
    for (let i = paralyzeChanges.length - 1; i >= 0; i--) {
      const chg = paralyzeChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      if (card.counters) {
        if ((chg.previousValue || 0) <= 0) {
          if (typeof card.counters.delete === "function") card.counters.delete("paralyze");
          else delete card.counters.paralyze;
        } else if (typeof card.counters.set === "function") {
          card.counters.set("paralyze", chg.previousValue);
        } else {
          card.counters.paralyze = chg.previousValue;
        }
      }
      if (chg.prevIsParalyzed !== undefined) card.isParalyzed = Boolean(chg.prevIsParalyzed);
      if (chg.prevParalyzeRounds !== undefined) card.paralyzeRounds = Number(chg.prevParalyzeRounds || 0);
      if (chg.prevParalyzePermanent !== undefined) card._paralyzePermanent = Boolean(chg.prevParalyzePermanent);
      if (chg.prevParalyzeDuration !== undefined) card._paralyzeDuration = chg.prevParalyzeDuration || "";
      extraDetails.push(`restored paralyze state on ${card.Name || card.id}`);
    }

    // 1f. Restore heal changes (counters, statuses, negative stat mods, aboutToBeDiscarded)
    const healChanges = Array.isArray(snapshot.healChanges) ? snapshot.healChanges : [];
    for (let i = healChanges.length - 1; i >= 0; i--) {
      const chg = healChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      if (card.counters && chg.prevCounters) {
        for (const [key, val] of Object.entries(chg.prevCounters)) {
          if (typeof card.counters.set === "function") card.counters.set(key, val);
          else card.counters[key] = val;
        }
      }
      if (chg.prevIsParalyzed !== undefined) card.isParalyzed = Boolean(chg.prevIsParalyzed);
      if (chg.prevParalyzeRounds !== undefined) card.paralyzeRounds = Number(chg.prevParalyzeRounds || 0);
      if (chg.prevParalyzePermanent !== undefined) card._paralyzePermanent = Boolean(chg.prevParalyzePermanent);
      if (chg.prevParalyzeDuration !== undefined) card._paralyzeDuration = chg.prevParalyzeDuration || "";
      if (chg.prevIsDiseased !== undefined) card.isDiseased = Boolean(chg.prevIsDiseased);
      if (chg.prevIsPoisoned !== undefined) card.isPoisoned = Boolean(chg.prevIsPoisoned);
      if (chg.prevIsSetAside !== undefined) card.isSetAside = Boolean(chg.prevIsSetAside);
      if (chg.prevSetAsideRounds !== undefined) card.setAsideRounds = Number(chg.prevSetAsideRounds || 0);
      if (chg.prevAboutToBeDiscarded !== undefined) card.aboutToBeDiscarded = Boolean(chg.prevAboutToBeDiscarded);
      if (card.counters) {
        if (chg.hadStrengthMod && chg.prevStrengthMod < 0) {
          this._restoreCounterValue(card.counters, "strength_mod", chg.prevStrengthMod, true);
        }
        if (chg.hadToughnessMod && chg.prevToughnessMod < 0) {
          this._restoreCounterValue(card.counters, "toughness_mod", chg.prevToughnessMod, true);
        }
      }
      if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
      extraDetails.push(`reverted heal on ${card.Name || card.id}`);
    }

    // 1g. Restore First Strike flag changes
    const firstStrikeChanges = Array.isArray(snapshot.firstStrikeChanges) ? snapshot.firstStrikeChanges : [];
    for (let i = firstStrikeChanges.length - 1; i >= 0; i--) {
      const chg = firstStrikeChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      card.hasFirstStrike = Boolean(chg.prevHasFirstStrike);
      card._firstStrikeDuration = chg.prevDuration || "";
      if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
      extraDetails.push(`reverted first strike on ${card.Name || card.id}`);
    }

    // 1h. Restore capture state flag changes (e.g. from ReleaseHandler)
    const captureStateChanges = Array.isArray(snapshot.captureStateChanges) ? snapshot.captureStateChanges : [];
    for (let i = captureStateChanges.length - 1; i >= 0; i--) {
      const chg = captureStateChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      card.isCaptured = Boolean(chg.prevIsCaptured);
    }

    // 1h2. Restore in-play placement flag changes (e.g. Dominants placed in Territory via `place`)
    const placedChanges = Array.isArray(snapshot.placedChanges) ? snapshot.placedChanges : [];
    for (let i = placedChanges.length - 1; i >= 0; i--) {
      const chg = placedChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      if (chg._reapplyIsPlaced === undefined) {
        chg._reapplyIsPlaced = Boolean(card.isPlaced);
      }
      card.isPlaced = Boolean(chg.prevIsPlaced);
    }

    // 1i. Restore End the Battle phase, flags, and cleared Chronicle items
    if (snapshot.endBattleState) {
      const eb = snapshot.endBattleState;
      if (eb.prevPhase) room.state.currentPhase = eb.prevPhase;
      if (eb.prevLastBattleCardPlayerId !== undefined) {
        room.state.lastBattleCardPlayerId = eb.prevLastBattleCardPlayerId;
      }
      if (room.state.battle && eb.prevBattle) {
        Object.assign(room.state.battle, eb.prevBattle);
      }
      if (Array.isArray(eb.clearedChronicleItems) && eb.clearedChronicleItems.length > 0 && room.state.effectChronicle?.items) {
        const { ChronicleRollbackService } = require("../services/ChronicleRollbackService");
        for (const itemData of eb.clearedChronicleItems) {
          if (!itemData || room.state.effectChronicle.items.some((x) => x?.id === itemData.id)) continue;
          room.state.effectChronicle.items.push(ChronicleRollbackService.buildChronicleItem(itemData));
        }
      }
      battlefieldAffected = true;
      extraDetails.push("restored ended battle state");
    }

    // 1j. Sprint D3: Site Access, Use Other Enhancements, Taunt, Side Battle, Repeat, Copy, Activate, Redirect, Hold, Phase
    const siteAccessChanges = Array.isArray(snapshot.siteAccessChanges) ? snapshot.siteAccessChanges : [];
    for (let i = siteAccessChanges.length - 1; i >= 0; i--) {
      const chg = siteAccessChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      card.hasSiteAccess = Boolean(chg.prevHasSiteAccess);
      card._siteAccess = chg.prevSiteAccess ? { ...chg.prevSiteAccess } : null;
      if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
    }
    if (snapshot.stateSiteAccessChange) {
      room.state._activeSiteAccess = snapshot.stateSiteAccessChange.prevValue
        ? { ...snapshot.stateSiteAccessChange.prevValue }
        : null;
      battlefieldAffected = true;
    }

    const uoeChanges = Array.isArray(snapshot.useOtherEnhancementsChanges) ? snapshot.useOtherEnhancementsChanges : [];
    for (let i = uoeChanges.length - 1; i >= 0; i--) {
      const chg = uoeChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      card._useOtherEnhancements = Array.isArray(chg.prevEntries)
        ? chg.prevEntries.map((e) => ({ ...e }))
        : undefined;
    }

    const tauntChanges = Array.isArray(snapshot.tauntChanges) ? snapshot.tauntChanges : [];
    for (let i = tauntChanges.length - 1; i >= 0; i--) {
      const chg = tauntChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      card.isTaunted = Boolean(chg.prevIsTaunted);
      card._taunt = chg.prevTaunt ? { ...chg.prevTaunt } : null;
    }

    if (snapshot.sideBattleState) {
      const sb = snapshot.sideBattleState;
      room.state._lastSideBattle = sb.prevLastSideBattle ? { ...sb.prevLastSideBattle } : null;
      for (const chg of sb.loserChanges || []) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (card) card.sideBattleLoser = Boolean(chg.prevValue);
      }
      battlefieldAffected = true;
    }

    const holdChanges = Array.isArray(snapshot.holdChanges) ? snapshot.holdChanges : [];
    for (let i = holdChanges.length - 1; i >= 0; i--) {
      const chg = holdChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      card.heldBy = chg.prevHeldBy ?? null;
      card.attachedTo = chg.prevAttachedTo ?? null;
      card.isHeld = Boolean(chg.prevIsHeld);
      if (chg.prevIsFaceDown !== undefined) card.isFaceDown = Boolean(chg.prevIsFaceDown);
      if (chg.prevIsFaceUp !== undefined) card.isFaceUp = Boolean(chg.prevIsFaceUp);
    }

    if (snapshot.redirectRecord) {
      const rr = snapshot.redirectRecord;
      const targetItem = room.state.effectChronicle?.items?.find?.((it) => it?.id === rr.itemId);
      if (targetItem) {
        targetItem._redirectedByPlayerId = rr.prevRedirectedBy || "";
        targetItem._redirectedTargetIds = Array.isArray(rr.prevRedirectedTargets)
          ? [...rr.prevRedirectedTargets]
          : undefined;
      }
    }

    if (snapshot.phaseChangeState) {
      const pc = snapshot.phaseChangeState;
      room.state.currentPhase = pc.prevPhase;
      room.state._battleRestriction = pc.prevBattleRestriction || "";
      room.state._pendingBeginNewPhase = pc.prevPendingBeginNewPhase
        ? { ...pc.prevPendingBeginNewPhase }
        : null;
      battlefieldAffected = true;
    }

    const nestedKeys = ["repeatedSnapshots", "copiedSnapshots", "activatedSnapshots"];
    for (const key of nestedKeys) {
      const list = Array.isArray(snapshot[key]) ? snapshot[key] : [];
      for (let i = list.length - 1; i >= 0; i--) {
        const subRes = this.revertSnapshot(room, list[i], actingPlayer, { ...options, actionFilter: null });
        reversedMovements.push(...subRes.reversedMovements);
        extraDetails.push(...subRes.extraDetails);
        if (subRes.battlefieldAffected) battlefieldAffected = true;
      }
    }

    const copyChanges = Array.isArray(snapshot.copyChanges) ? snapshot.copyChanges : [];
    for (let i = copyChanges.length - 1; i >= 0; i--) {
      const chg = copyChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
      if (!card) continue;
      card._copiedAbilities = Array.isArray(chg.prevCopiedAbilities)
        ? chg.prevCopiedAbilities.map((e) => ({ ...e }))
        : undefined;
      if (chg.copiedAttributes) {
        card.inGameBrigade = chg.prevBrigade || "";
        if (chg.prevStrength !== undefined) card.Strength = chg.prevStrength;
        if (chg.prevToughness !== undefined) card.Toughness = chg.prevToughness;
        if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
      }
    }

    // 2. Reverse stat counter modifications in reverse order
    const mods = Array.isArray(snapshot.modifications) ? snapshot.modifications : [];
    for (let i = mods.length - 1; i >= 0; i--) {
      const mod = mods[i];
      const card = mod?.cardId ? room.cardLookup?.get(mod.cardId) : null;
      if (!card || !card.counters) continue;

      this._restoreCounterValue(card.counters, "strength_mod", mod.prevStrengthMod, mod.hadStrengthMod);
      this._restoreCounterValue(card.counters, "toughness_mod", mod.prevToughnessMod, mod.hadToughnessMod);

      if (card.zone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }
      extraDetails.push(`reverted stats on ${formatCardLink(card)}`);
    }

    // 3. Reverse immunity / protection flags and zone protections
    if (snapshot.zoneProtectionChange?.cardId) {
      const sourceCard = room.cardLookup?.get(snapshot.zoneProtectionChange.cardId);
      if (sourceCard) {
        if (snapshot.zoneProtectionChange._reapplyZoneProtection === undefined) {
          snapshot.zoneProtectionChange._reapplyZoneProtection = sourceCard._zoneProtection
            ? { ...sourceCard._zoneProtection }
            : null;
        }
        const prevZP = snapshot.zoneProtectionChange.prevZoneProtection;
        sourceCard._zoneProtection = prevZP ? { ...prevZP } : null;
      }
    }

    const immunityChanges = Array.isArray(snapshot.immunityChanges) ? snapshot.immunityChanges : [];
    for (let i = immunityChanges.length - 1; i >= 0; i--) {
      const chg = immunityChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
      if (!card) continue;

      if (!chg._reapplyState) {
        chg._reapplyState = {
          isImmune: Boolean(card.isImmune),
          isProtected: Boolean(card.isProtected),
          protectionReason: card.protectionReason || "",
          _protection: card._protection ? { ...card._protection } : null,
        };
      }

      card.isImmune = Boolean(chg.prevIsImmune);
      card.isProtected = Boolean(chg.prevIsProtected);
      card.protectionReason = chg.prevProtectionReason || "";
      card._protection = chg.prevProtection ? { ...chg.prevProtection } : null;

      if (card.zone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }
      extraDetails.push(`reverted protection on ${formatCardLink(card)}`);
    }

    if (immunityChanges.length > 0 || snapshot.zoneProtectionChange || snapshot.isDynamicAura) {
      const { ProtectionStatusService } = require("../services/ProtectionStatusService");
      ProtectionStatusService.sync(room);
    }

    // 3a. Reverse GainHandler modifier/attribute/trait grants
    const gainChanges = Array.isArray(snapshot.gainChanges) ? snapshot.gainChanges : [];
    if (gainChanges.length > 0) {
      let protSyncNeeded = false;
      for (let i = gainChanges.length - 1; i >= 0; i--) {
        const chg = gainChanges[i];
        const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
        if (!card) continue;

        if (!chg._reapplyState) {
          chg._reapplyState = {
            _grantedModifiers: Array.isArray(card._grantedModifiers) ? card._grantedModifiers.map((m) => ({ ...m })) : null,
            _grantedEffects: Array.isArray(card._grantedEffects) ? card._grantedEffects.map((g) => ({ ...g })) : null,
            inGameBrigade: card.inGameBrigade || "",
            Class: card.Class || "",
            inGameAlignment: card.inGameAlignment || "",
          };
        }

        const hadCbi = Array.isArray(card._grantedModifiers) && card._grantedModifiers.some((m) => m?.modifierType === "cannot_be_ignored");
        card._grantedModifiers = Array.isArray(chg.prevModifiers) ? chg.prevModifiers.map((m) => ({ ...m })) : undefined;
        card._grantedEffects = Array.isArray(chg.prevGrantedEffects) ? chg.prevGrantedEffects.map((g) => ({ ...g })) : undefined;
        card.inGameBrigade = chg.prevBrigade || "";
        card.Class = chg.prevClass || "";
        card.inGameAlignment = chg.prevAlignment || "";
        if (hadCbi) protSyncNeeded = true;
        if (card.zone === ZONES.BATTLEFIELD) {
          battlefieldAffected = true;
        }
        extraDetails.push(`reverted gain on ${formatCardLink(card)}`);
      }
      if (protSyncNeeded) {
        const { ProtectionStatusService } = require("../services/ProtectionStatusService");
        ProtectionStatusService.sync(room);
      }
    }

    // 3b. Reverse convert alignment/type/flip changes
    const convertChanges = Array.isArray(snapshot.convertChanges) ? snapshot.convertChanges : [];
    for (let i = convertChanges.length - 1; i >= 0; i--) {
      const chg = convertChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
      if (!card) continue;

      if (!chg._reapplyState) {
        chg._reapplyState = {
          inGameAlignment: card.inGameAlignment || "",
          inGameType: card.inGameType || "",
          inGameBrigade: card.inGameBrigade || "",
          isFlipped: Boolean(card.isFlipped),
        };
      }

      card.inGameAlignment = chg.prevInGameAlignment || "";
      card.inGameType = chg.prevInGameType || "";
      card.inGameBrigade = chg.prevInGameBrigade || "";
      card.isFlipped = Boolean(chg.prevIsFlipped);

      if (card.zone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }
      extraDetails.push(`reverted conversion on ${formatCardLink(card)}`);
    }

    // 3b. Reverse logical set-aside flags and counters
    const setAsideChanges = Array.isArray(snapshot.setAsideChanges) ? snapshot.setAsideChanges : [];
    for (let i = setAsideChanges.length - 1; i >= 0; i--) {
      const chg = setAsideChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
      if (!card) continue;

      if (!chg._reapplyState) {
        const isMap = typeof card.counters?.get === "function";
        chg._reapplyState = {
          isSetAside: Boolean(card.isSetAside),
          setAsideRounds: card.setAsideRounds || 0,
          setAsideCounter: isMap ? (card.counters.get("setaside") || 0) : (card.counters?.setaside || 0),
          hadSetAsideCounter: isMap
            ? card.counters.has("setaside")
            : Object.prototype.hasOwnProperty.call(card.counters || {}, "setaside"),
        };
      }

      card.isSetAside = Boolean(chg.prevIsSetAside);
      card.setAsideRounds = chg.prevSetAsideRounds || 0;
      this._restoreCounterValue(card.counters, "setaside", chg.prevSetAsideCounter, chg.hadSetAsideCounter);

      if (card.zone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }
      extraDetails.push(`reverted set-aside on ${formatCardLink(card)}`);
    }

    // 3c. Reverse attachment removals (e.g. occupied Site leaving play while Lost Souls remain)
    const attachmentChanges = Array.isArray(snapshot.attachmentChanges) ? snapshot.attachmentChanges : [];
    for (let i = attachmentChanges.length - 1; i >= 0; i--) {
      const chg = attachmentChanges[i];
      const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
      if (!card) continue;
      if (chg._reapplyAttachedTo === undefined) {
        chg._reapplyAttachedTo = card.attachedTo ?? null;
      }
      card.attachedTo = chg.prevAttachedTo ?? null;
    }

    // 3d. Reverse deactivated Artifacts that were displaced when activating a new Artifact (REG 927-929)
    const deactivatedArtifacts = Array.isArray(snapshot.deactivatedArtifacts) ? snapshot.deactivatedArtifacts : [];
    const reactivatedArtifacts = [];
    for (let i = deactivatedArtifacts.length - 1; i >= 0; i--) {
      const entry = deactivatedArtifacts[i];
      const card = entry?.cardId ? room.cardLookup?.get(entry.cardId) : null;
      if (!card) continue;
      if (entry._reapplyIsFaceUp === undefined) {
        entry._reapplyIsFaceUp = Boolean(card.isFaceUp);
        entry._reapplyIsFaceDown = Boolean(card.isFaceDown);
      }
      card.isFaceUp = Boolean(entry.prevIsFaceUp);
      card.isFaceDown = Boolean(entry.prevIsFaceDown);
      if (card.zone === ZONES.ARTIFACT && card.isFaceUp && !card.isFaceDown) {
        reactivatedArtifacts.push(card);
      }
      extraDetails.push(`re-activated ${formatCardLink(card)}`);
    }
    if (reactivatedArtifacts.length > 0) {
      const { StaticAbilityService } = require("../services/StaticAbilityService");
      for (const art of reactivatedArtifacts) {
        const owner = (art.controllerId && room.state?.players?.get?.(art.controllerId)) || actingPlayer;
        if (owner) {
          StaticAbilityService.activateForCards(room, owner, [art]);
        }
      }
      const { NegateStatusService } = require("../services/NegateStatusService");
      NegateStatusService.sync(room);
    }

    // 4. Deterministically restore pre-shuffle deck order snapshots (after movements returned cards)
    const deckOrderSnapshots = Array.isArray(snapshot.deckOrderSnapshots)
      ? snapshot.deckOrderSnapshots
      : [];
    for (let i = deckOrderSnapshots.length - 1; i >= 0; i--) {
      const deckSnap = deckOrderSnapshots[i];
      if (!deckSnap || !Array.isArray(deckSnap.previousCardIds)) continue;
      const deckOwner =
        (deckSnap.playerId && room.state.players?.get(deckSnap.playerId)) || actingPlayer;
      if (!deckOwner) continue;

      const targetZone = deckSnap.zone || ZONES.DECK;
      const zoneArr = getZoneCollection(deckOwner, room.state, targetZone);
      if (!zoneArr) continue;

      const currentCards = Array.from(zoneArr);
      const byId = new Map(currentCards.map((c) => [c.id, c]));
      const ordered = [];
      const used = new Set();

      for (const cid of deckSnap.previousCardIds) {
        const match = byId.get(cid);
        if (match && !used.has(cid)) {
          ordered.push(match);
          used.add(cid);
        }
      }
      for (const c of currentCards) {
        if (!used.has(c.id)) {
          ordered.push(c);
          used.add(c.id);
        }
      }

      if (typeof zoneArr.clear === "function") {
        replaceArraySchemaOrder(zoneArr, ordered);
      } else {
        zoneArr.splice(0, zoneArr.length, ...ordered);
      }
      extraDetails.push("restored deck order");
    }

    // 5. Revert recorded phase-play entries if any
    const phasePlaySeqs = Array.isArray(snapshot.phasePlaySeqs) ? snapshot.phasePlaySeqs : [];
    if (phasePlaySeqs.length > 0) {
      const { PhasePlayTracker } = require("../services/PhasePlayTracker");
      for (const seq of phasePlaySeqs) {
        PhasePlayTracker.removeBySequence(room, seq);
      }
    }

    const searchSeqs = Array.isArray(snapshot.searchSeqs) ? snapshot.searchSeqs : [];
    if (searchSeqs.length > 0) {
      const { SearchTracker } = require("../services/SearchTracker");
      for (const seq of searchSeqs) {
        SearchTracker.removeBySequence(room, seq);
      }
    }

    if (Array.isArray(snapshot.activatedLostSoulIds)) {
      for (const lsId of snapshot.activatedLostSoulIds) {
        const lsCard = lsId ? room.cardLookup?.get(lsId) : null;
        if (lsCard) {
          lsCard._lostSoulActivated = false;
        }
      }
    }

    // 6. Revert redeemedSouls counter changes and mid-battle rescueAlreadySucceeded flag
    const redeemedSoulChanges = Array.isArray(snapshot.redeemedSoulChanges)
      ? snapshot.redeemedSoulChanges
      : [];
    for (let i = redeemedSoulChanges.length - 1; i >= 0; i--) {
      const chg = redeemedSoulChanges[i];
      const targetPlayer = chg?.playerId ? room.state.players?.get(chg.playerId) : null;
      if (targetPlayer && typeof chg.prevRedeemedSouls === "number") {
        if (chg._reapplyRedeemedSouls === undefined) {
          chg._reapplyRedeemedSouls = targetPlayer.redeemedSouls;
        }
        targetPlayer.redeemedSouls = chg.prevRedeemedSouls;
      }
    }
    if (snapshot.rescueAlreadySucceededChange && room.state?.battle) {
      if (snapshot.rescueAlreadySucceededChange._reapplyValue === undefined) {
        snapshot.rescueAlreadySucceededChange._reapplyValue = Boolean(room.state.battle.rescueAlreadySucceeded);
      }
      room.state.battle.rescueAlreadySucceeded = Boolean(
        snapshot.rescueAlreadySucceededChange.prevValue
      );
    }

    // 7. Refund activation tracking (skipped for Interrupt per REG Interrupt -> How to Play)
    if (refundActivation && snapshot.activationId) {
      AbilityActivationTracker.refundActivation(room, {
        activationId: snapshot.activationId,
        reason: options.isUndo ? "undo" : (options.refundReason || "negated"),
      });
      try {
        const { ManualAbilityService } = require("../services/ManualAbilityService");
        ManualAbilityService.syncByActivationId(room, snapshot.activationId);
      } catch (_e) {}
    }
    if (!preserveBattlePresence && Array.isArray(snapshot.battleEntryIds)) {
      for (let i = snapshot.battleEntryIds.length - 1; i >= 0; i--) {
        BattleEntryTracker.undoBattleEntry(room.state, snapshot.battleEntryIds[i], room.cardLookup);
        battlefieldAffected = true;
      }
    }
    if (!preserveBattlePresence && snapshot.prevBattleEntryMeta) {
      BattleEntryTracker.restoreBattleMeta(room.state, snapshot.prevBattleEntryMeta);
    }

    if (snapshot.restrictionEntryId) {
      const { RestrictService } = require("../services/RestrictService");
      RestrictService.removeById(room, snapshot.restrictionEntryId);
    }

    if (snapshot.preventionEntryId) {
      const { PreventService } = require("../services/PreventService");
      PreventService.removeById(room, snapshot.preventionEntryId);
    }

    if (snapshot.registeredBattleInterceptorId) {
      const { BattleNextCardInterceptorService } = require("../services/BattleNextCardInterceptorService");
      BattleNextCardInterceptorService.remove(room, snapshot.registeredBattleInterceptorId);
    }

    if (snapshot.preventedByEntry?.id) {
      const { PreventService } = require("../services/PreventService");
      PreventService.decrementUsage(room, snapshot.preventedByEntry.id, snapshot.preventedByEntry);
    }

    // 8. Chained Negate / Interrupt snapshot reversal (arbitrary depth N Negate chains & Undo)
    if (snapshot.negateRecord) {
      const { AbilityExecutionLedger } = require("../services/AbilityExecutionLedger");
      const reactivatedSnaps = Array.isArray(snapshot.negateRecord.reactivatedSnapshots)
        ? snapshot.negateRecord.reactivatedSnapshots
        : [];
      const affectedExecs = Array.isArray(snapshot.negateRecord.affectedExecs)
        ? snapshot.negateRecord.affectedExecs
        : [];

      // During Undo (or when no affectedExecs will reactivate downstream negates),
      // revert reactivatedSnapshots in reverse order and propagate nested non-control execIds
      // so deep-chain Undo re-applies reverted downstream effects accurately.
      // During live Negate-on-Negate with affectedExecs, downstream reactivated effects are
      // cleanly re-negated once when the restored prior Negate reactivates in applyNegateCascade.
      const shouldRevertReactivatedSnaps = Boolean(options.isUndo) || affectedExecs.length === 0;
      if (shouldRevertReactivatedSnaps) {
        for (let i = reactivatedSnaps.length - 1; i >= 0; i--) {
          const subRes = this.revertSnapshot(room, reactivatedSnaps[i], actingPlayer, {
            ...options,
            actionFilter: null,
          });
          reversedMovements.push(...subRes.reversedMovements);
          extraDetails.push(...subRes.extraDetails);
          if (subRes.battlefieldAffected) battlefieldAffected = true;
          if (options.isUndo && subRes.reactivateExecIds?.length) {
            reactivateExecIds.push(...subRes.reactivateExecIds);
          }
        }
      }

      for (const aff of affectedExecs) {
        if (!aff?.execId) continue;
        AbilityExecutionLedger.setStatus(room, aff.execId, aff.prevStatus, {
          stepIndices: Array.isArray(aff.stepIndices) && aff.stepIndices.length > 0 ? aff.stepIndices : null,
          markReverted: false,
          skipUndo: Boolean(options.isUndo),
        });
        for (const actId of aff.prevActivationIds || []) {
          AbilityActivationTracker.unrefundActivation(room, { activationId: actId });
          try {
            const { ManualAbilityService } = require("../services/ManualAbilityService");
            ManualAbilityService.syncByActivationId(room, actId);
          } catch (_e) {}
        }
        reactivateExecIds.push(aff.execId);
      }
      if (snapshot.negateRecord.createdSuppressionId) {
        removedSuppressionIds.push(snapshot.negateRecord.createdSuppressionId);
      }
      if (!options.isUndo && snapshot.negateRecord.negatedSiContext) {
        retriggerSiContexts.push(snapshot.negateRecord.negatedSiContext);
      }
      if (!options.isUndo && Array.isArray(snapshot.negateRecord.retriggeredSiContexts)) {
        for (const siCtx of snapshot.negateRecord.retriggeredSiContexts) {
          if (siCtx) cancelRetriggeredSiContexts.push(siCtx);
        }
      }
    }

    if (snapshot.interruptRecord) {
      const reactivatedSnaps = Array.isArray(snapshot.interruptRecord.reactivatedSnapshots)
        ? snapshot.interruptRecord.reactivatedSnapshots
        : [];
      for (let i = reactivatedSnaps.length - 1; i >= 0; i--) {
        const subRes = this.revertSnapshot(room, reactivatedSnaps[i], actingPlayer, {
          ...options,
          actionFilter: null,
        });
        reversedMovements.push(...subRes.reversedMovements);
        extraDetails.push(...subRes.extraDetails);
        if (subRes.battlefieldAffected) battlefieldAffected = true;
      }
      if (snapshot.interruptRecord.frameId) {
        abortedFrameIds.push(snapshot.interruptRecord.frameId);
      }
      if (options.isUndo && Array.isArray(snapshot.interruptRecord.affectedExecs)) {
        const { AbilityExecutionLedger } = require("../services/AbilityExecutionLedger");
        for (const aff of snapshot.interruptRecord.affectedExecs) {
          if (!aff?.execId) continue;
          AbilityExecutionLedger.setStatus(room, aff.execId, aff.prevStatus, {
            stepIndices: Array.isArray(aff.stepIndices) && aff.stepIndices.length > 0 ? aff.stepIndices : null,
            markReverted: false,
            skipUndo: true,
          });
          reactivateExecIds.push(aff.execId);
        }
      }
    }

    if (snapshot.visibilityChange) {
      const { CardVisibilityService } = require("../services/CardVisibilityService");
      CardVisibilityService.revertSession(room, snapshot.visibilityChange);
      extraDetails.push("reverted card visibility");
    }

    if (
      options.isUndo !== false &&
      Array.isArray(snapshot.replacementSnapshots) &&
      snapshot.replacementSnapshots.length > 0
    ) {
      for (let i = snapshot.replacementSnapshots.length - 1; i >= 0; i--) {
        const subRes = this.revertSnapshot(room, snapshot.replacementSnapshots[i], actingPlayer, {
          ...options,
          actionFilter: null,
        });
        reversedMovements.push(...subRes.reversedMovements);
        extraDetails.push(...subRes.extraDetails);
        if (subRes.battlefieldAffected) battlefieldAffected = true;
      }
    }

    return {
      reversedMovements,
      extraDetails,
      battlefieldAffected,
      reactivateExecIds,
      removedSuppressionIds,
      abortedFrameIds,
      retriggerSiContexts,
      cancelRetriggeredSiContexts,
    };
  }

  /**
   * Reverses an array of MutationSnapshots in reverse chronological order.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {Array<object>} snapshots Mutation snapshot sequence.
   * @param {object} [actingPlayer] Acting player performing the rollback.
   * @param {object} [options={}] Reversal flags forwarded to `revertSnapshot`.
   * @returns {{
   *   reversedMovements: Array<{ cardOrName: any, fromZone: string, toZone: string, isOpponent: boolean }>,
   *   extraDetails: string[],
   *   battlefieldAffected: boolean
   * }}
   */
  static revertSnapshots(room, snapshots, actingPlayer = null, options = {}) {
    const reversedMovements = [];
    const extraDetails = [];
    const reactivateExecIds = [];
    const removedSuppressionIds = [];
    const abortedFrameIds = [];
    const retriggerSiContexts = [];
    const cancelRetriggeredSiContexts = [];
    let battlefieldAffected = false;

    if (!Array.isArray(snapshots) || snapshots.length === 0) {
      return {
        reversedMovements,
        extraDetails,
        battlefieldAffected,
        reactivateExecIds,
        removedSuppressionIds,
        abortedFrameIds,
        retriggerSiContexts,
        cancelRetriggeredSiContexts,
      };
    }

    for (let i = snapshots.length - 1; i >= 0; i--) {
      const res = this.revertSnapshot(room, snapshots[i], actingPlayer, options);
      if (res.reversedMovements.length > 0) reversedMovements.push(...res.reversedMovements);
      if (res.extraDetails.length > 0) extraDetails.push(...res.extraDetails);
      if (res.battlefieldAffected) battlefieldAffected = true;
      if (res.reactivateExecIds?.length) reactivateExecIds.push(...res.reactivateExecIds);
      if (res.removedSuppressionIds?.length) removedSuppressionIds.push(...res.removedSuppressionIds);
      if (res.abortedFrameIds?.length) abortedFrameIds.push(...res.abortedFrameIds);
      if (res.retriggerSiContexts?.length) retriggerSiContexts.push(...res.retriggerSiContexts);
      if (res.cancelRetriggeredSiContexts?.length) cancelRetriggeredSiContexts.push(...res.cancelRetriggeredSiContexts);
    }

    return {
      reversedMovements,
      extraDetails,
      battlefieldAffected,
      reactivateExecIds,
      removedSuppressionIds,
      abortedFrameIds,
      retriggerSiContexts,
      cancelRetriggeredSiContexts,
    };
  }

  /**
   * Forward-replays a previously reverted MutationSnapshot 1:1 without invoking handlers,
   * battle-entry triggers, interactive prompts, Special Initiative, or action telegraphs.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} snapshot Captured MutationSnapshot.
   * @param {object|null} [actingPlayer=null] Acting player controlling the reactivated ability.
   * @param {object} [options={}] Replay options forwarded to EffectMutationReapplier.
   * @returns {{ applied: boolean, snapshot: object|null, battlefieldAffected: boolean }}
   */
  static reapplySnapshot(room, snapshot, actingPlayer = null, options = {}) {
    return EffectMutationReapplier.reapplySnapshot(room, snapshot, actingPlayer, options);
  }

  /** @private */
  static _restoreCounterValue(counters, key, prevValue = 0, hadKey = true) {
    if (!counters) return;
    const numericPrev = typeof prevValue === "number" ? prevValue : 0;
    if (typeof counters.set === "function") {
      if (hadKey === false && numericPrev === 0 && typeof counters.delete === "function") {
        counters.delete(key);
      } else {
        counters.set(key, numericPrev);
      }
    } else if (hadKey === false && numericPrev === 0) {
      delete counters[key];
    } else {
      counters[key] = numericPrev;
    }
  }
}

module.exports = { EffectMutationReverser };

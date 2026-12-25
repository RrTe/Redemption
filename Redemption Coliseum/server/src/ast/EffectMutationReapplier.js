// server/src/ast/EffectMutationReapplier.js
const {
  restoreCardAtIndex,
  getZoneCollection,
  replaceArraySchemaOrder,
} = require("../services/cardService");
const { MoveCardSnapshotHelper } = require("../commands/MoveCardSnapshotHelper");
const { ZONES, PILE_ZONES } = require("../../../shared/zones");
const { AST_ACTIONS } = require("../../../shared/astConstants");

const IN_PLAY_ZONES = new Set([ZONES.BATTLEFIELD, ZONES.TERRITORY, ZONES.ARTIFACT]);
const BOARD_SURFACE_ZONES = new Set([
  ZONES.BATTLEFIELD,
  ZONES.TERRITORY,
  ZONES.LAND_OF_BONDAGE,
  ZONES.SET_ASIDE,
  ZONES.ARTIFACT,
]);

/**
 * Pure forward-replay utility that restores previously reverted AST MutationSnapshots 1:1
 * without re-executing handlers, triggering battle-entry abilities, prompting players,
 * opening Special Initiative windows, or emitting action telegraphs.
 */
class EffectMutationReapplier {
  /**
   * Re-applies a single previously reverted MutationSnapshot onto the live room state.
   * Returns a fresh revertible snapshot so subsequent Undo / Negate / Interrupt rollbacks work atomically.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} snapshot Previously recorded MutationSnapshot.
   * @param {object|null} [actingPlayer=null] Controller of the reactivating ability.
   * @param {object} [options={}] Replay options (`requireCurrentZoneMatch`, `skipDivertedLostSouls`, `sourceExecId`).
   * @returns {{
   *   applied: boolean,
   *   snapshot: object|null,
   *   battlefieldAffected: boolean,
   * }}
   */
  static reapplySnapshot(room, snapshot, actingPlayer = null, options = {}) {
    const empty = { applied: false, snapshot: null, battlefieldAffected: false };
    if (!room || !room.state || !snapshot) return empty;

    const { EffectMutationReverser } = require("./EffectMutationReverser");
    const requireCurrentZoneMatch = options.requireCurrentZoneMatch !== false;
    const skipDivertedLostSouls = options.skipDivertedLostSouls !== false;
    const restoreAsMuchAsPossible = Boolean(options.restoreAsMuchAsPossible);

    const reapplied = {
      action: snapshot.action || "",
      timestamp: Date.now(),
      playerId: snapshot.playerId || actingPlayer?.sessionId || "",
      cardId: snapshot.cardId || "",
    };
    if (snapshot._effect) reapplied._effect = snapshot._effect;
    if (snapshot._selectionMode) reapplied._selectionMode = snapshot._selectionMode;
    if (Array.isArray(snapshot._selectedTargetIds)) {
      reapplied._selectedTargetIds = [...snapshot._selectedTargetIds];
    }
    if (Array.isArray(snapshot.targetCardIds)) {
      reapplied.targetCardIds = [...snapshot.targetCardIds];
    }
    if (snapshot.leaderCardId) reapplied.leaderCardId = snapshot.leaderCardId;
    if (Array.isArray(snapshot.bandedCards)) {
      reapplied.bandedCards = snapshot.bandedCards.map((b) => ({ ...b }));
    }

    let battlefieldAffected = false;
    let appliedAny = false;

    // 1. Replay card zone movements in original forward order
    const movements = EffectMutationReverser.extractMovements(snapshot, actingPlayer);
    if (movements.length > 0) {
      const moveRes = this._reapplyMovements(room, snapshot, movements, actingPlayer, {
        requireCurrentZoneMatch,
        skipDivertedLostSouls,
        restoreAsMuchAsPossible,
      });
      if (moveRes.movedCards.length > 0) {
        reapplied.movedCards = moveRes.movedCards;
        appliedAny = true;
      }
      if (moveRes.battlefieldAffected) battlefieldAffected = true;
    }

    // 2. Replay stat counter modifications relative to current counter values
    if (Array.isArray(snapshot.modifications) && snapshot.modifications.length > 0) {
      const modRes = this._reapplyModifications(room, snapshot.modifications, { restoreAsMuchAsPossible });
      if (modRes.modifications.length > 0) {
        reapplied.modifications = modRes.modifications;
        appliedAny = true;
      }
      if (modRes.battlefieldAffected) battlefieldAffected = true;
    }

    // 3. Replay zone & card immunity / protection state
    if (snapshot.zoneProtectionChange?.cardId) {
      const sourceCard = room.cardLookup?.get(snapshot.zoneProtectionChange.cardId);
      if (sourceCard && (!restoreAsMuchAsPossible || BOARD_SURFACE_ZONES.has(sourceCard.zone))) {
        const nextZP = snapshot.zoneProtectionChange._reapplyZoneProtection
          ? { ...snapshot.zoneProtectionChange._reapplyZoneProtection }
          : (snapshot.protectionDef
            ? { ...snapshot.protectionDef, sourceCardId: snapshot.cardId || "" }
            : null);
        reapplied.zoneProtectionChange = {
          cardId: sourceCard.id,
          prevZoneProtection: sourceCard._zoneProtection ? { ...sourceCard._zoneProtection } : null,
          _reapplyZoneProtection: nextZP ? { ...nextZP } : null,
        };
        sourceCard._zoneProtection = nextZP;
        appliedAny = true;
      }
    }

    if (Array.isArray(snapshot.immunityChanges) && snapshot.immunityChanges.length > 0) {
      const immRes = this._reapplyImmunityChanges(room, snapshot, { restoreAsMuchAsPossible });
      if (immRes.immunityChanges.length > 0) {
        reapplied.immunityChanges = immRes.immunityChanges;
        reapplied.protectedCardIds = immRes.immunityChanges.map((c) => c.cardId);
        if (snapshot.protectionDef) reapplied.protectionDef = snapshot.protectionDef;
        appliedAny = true;
      }
      if (immRes.battlefieldAffected) battlefieldAffected = true;
    }

    if (snapshot.isDynamicAura && snapshot.protectionDef) {
      reapplied.isDynamicAura = true;
      reapplied.protectionDef = snapshot.protectionDef;
      if (snapshot.targetDef) reapplied.targetDef = snapshot.targetDef;
      appliedAny = true;
    }

    if (
      snapshot.zoneProtectionChange?.cardId ||
      (Array.isArray(snapshot.immunityChanges) && snapshot.immunityChanges.length > 0) ||
      (snapshot.isDynamicAura && snapshot.protectionDef)
    ) {
      const { ProtectionStatusService } = require("../services/ProtectionStatusService");
      ProtectionStatusService.sync(room);
    }

    if (Array.isArray(snapshot.convertChanges) && snapshot.convertChanges.length > 0) {
      const reappliedConverts = [];
      for (const chg of snapshot.convertChanges) {
        const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
        if (!card || (restoreAsMuchAsPossible && !BOARD_SURFACE_ZONES.has(card.zone))) continue;
        const prevInGameAlignment = card.inGameAlignment || "";
        const prevInGameType = card.inGameType || "";
        const prevInGameBrigade = card.inGameBrigade || "";
        const prevIsFlipped = Boolean(card.isFlipped);
        const nextState = chg._reapplyState || chg;
        card.inGameAlignment = nextState.nextInGameAlignment ?? nextState.inGameAlignment ?? "";
        card.inGameType = nextState.nextInGameType ?? nextState.inGameType ?? "";
        card.inGameBrigade = nextState.nextInGameBrigade ?? nextState.inGameBrigade ?? "";
        card.isFlipped = Boolean(nextState.nextIsFlipped ?? nextState.isFlipped);
        reappliedConverts.push({
          ...chg,
          prevInGameAlignment,
          prevInGameType,
          prevInGameBrigade,
          prevIsFlipped,
        });
        if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
        appliedAny = true;
      }
      if (reappliedConverts.length > 0) {
        reapplied.convertChanges = reappliedConverts;
      }
    }

    // 4. Replay set-aside flags and counters
    if (Array.isArray(snapshot.setAsideChanges) && snapshot.setAsideChanges.length > 0) {
      const saRes = this._reapplySetAsideChanges(room, snapshot.setAsideChanges, { restoreAsMuchAsPossible });
      if (saRes.setAsideChanges.length > 0) {
        reapplied.setAsideChanges = saRes.setAsideChanges;
        appliedAny = true;
      }
      if (saRes.battlefieldAffected) battlefieldAffected = true;
    }

    // 5. Replay attachment mutations
    if (Array.isArray(snapshot.attachmentChanges) && snapshot.attachmentChanges.length > 0) {
      const attChanges = [];
      for (const chg of snapshot.attachmentChanges) {
        const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
        if (!card) continue;
        const nextAttachedTo = chg._reapplyAttachedTo !== undefined ? chg._reapplyAttachedTo : null;
        if (restoreAsMuchAsPossible) {
          if (!BOARD_SURFACE_ZONES.has(card.zone)) continue;
          if (nextAttachedTo) {
            const host = room.cardLookup?.get(nextAttachedTo);
            if (!host || !BOARD_SURFACE_ZONES.has(host.zone)) continue;
          }
        }
        attChanges.push({
          cardId: card.id,
          prevAttachedTo: card.attachedTo ?? null,
          _reapplyAttachedTo: nextAttachedTo,
        });
        card.attachedTo = nextAttachedTo;
        appliedAny = true;
      }
      if (attChanges.length > 0) reapplied.attachmentChanges = attChanges;
    }

    // 6. Replay redeemedSouls & mid-battle rescue flag changes
    if (Array.isArray(snapshot.redeemedSoulChanges) && snapshot.redeemedSoulChanges.length > 0) {
      const rsChanges = [];
      for (const chg of snapshot.redeemedSoulChanges) {
        const targetPlayer = chg?.playerId ? room.state.players?.get(chg.playerId) : null;
        if (!targetPlayer || typeof chg._reapplyRedeemedSouls !== "number") continue;
        rsChanges.push({
          playerId: chg.playerId,
          prevRedeemedSouls: targetPlayer.redeemedSouls,
          _reapplyRedeemedSouls: chg._reapplyRedeemedSouls,
        });
        targetPlayer.redeemedSouls = chg._reapplyRedeemedSouls;
        appliedAny = true;
      }
      if (rsChanges.length > 0) reapplied.redeemedSoulChanges = rsChanges;
    }

    if (snapshot.rescueAlreadySucceededChange && room.state?.battle) {
      const nextVal = snapshot.rescueAlreadySucceededChange._reapplyValue !== undefined
        ? Boolean(snapshot.rescueAlreadySucceededChange._reapplyValue)
        : !snapshot.rescueAlreadySucceededChange.prevValue;
      reapplied.rescueAlreadySucceededChange = {
        prevValue: Boolean(room.state.battle.rescueAlreadySucceeded),
        _reapplyValue: nextVal,
      };
      room.state.battle.rescueAlreadySucceeded = nextVal;
      appliedAny = true;
    }

    // 7. Replay suspended Interrupt / Negate control records with exact preserved targets (REG L1969)
    if (snapshot.interruptRecord) {
      const ctrlRes = this._reapplyInterruptRecord(room, snapshot, actingPlayer, options);
      if (ctrlRes.interruptRecord) {
        reapplied.interruptRecord = ctrlRes.interruptRecord;
        appliedAny = true;
      }
      if (ctrlRes.battlefieldAffected) battlefieldAffected = true;
    }

    if (snapshot.negateRecord) {
      const ctrlRes = this._reapplyNegateRecord(room, snapshot, actingPlayer, options);
      if (ctrlRes.negateRecord) {
        reapplied.negateRecord = ctrlRes.negateRecord;
        appliedAny = true;
      }
      if (ctrlRes.battlefieldAffected) battlefieldAffected = true;
    }

    if (snapshot.restrictionEntry) {
      const { RestrictService } = require("../services/RestrictService");
      if (RestrictService.restoreEntry(room, snapshot.restrictionEntry)) {
        reapplied.restrictionEntryId = snapshot.restrictionEntry.id;
        reapplied.restrictionEntry = snapshot.restrictionEntry;
        appliedAny = true;
      }
    }

    if (snapshot.preventionEntry) {
      const { PreventService } = require("../services/PreventService");
      if (PreventService.restoreEntry(room, snapshot.preventionEntry)) {
        reapplied.preventionEntryId = snapshot.preventionEntry.id;
        reapplied.preventionEntry = snapshot.preventionEntry;
        appliedAny = true;
      }
    }

    if (Array.isArray(snapshot.gainChanges) && snapshot.gainChanges.length > 0) {
      let protSyncNeeded = false;
      for (const chg of snapshot.gainChanges) {
        const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
        if (!card || !chg._reapplyState) continue;
        card._grantedModifiers = Array.isArray(chg._reapplyState._grantedModifiers)
          ? chg._reapplyState._grantedModifiers.map((m) => ({ ...m }))
          : undefined;
        card._grantedEffects = Array.isArray(chg._reapplyState._grantedEffects)
          ? chg._reapplyState._grantedEffects.map((g) => ({ ...g }))
          : undefined;
        card.inGameBrigade = chg._reapplyState.inGameBrigade || "";
        card.Class = chg._reapplyState.Class || "";
        card.inGameAlignment = chg._reapplyState.inGameAlignment || "";
        if (Array.isArray(card._grantedModifiers) && card._grantedModifiers.some((m) => m?.modifierType === "cannot_be_ignored")) {
          protSyncNeeded = true;
        }
        if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
        appliedAny = true;
      }
      if (protSyncNeeded) {
        const { ProtectionStatusService } = require("../services/ProtectionStatusService");
        ProtectionStatusService.sync(room);
      }
    }

    // 8. Replay Sprint D2 status/combat mutations (disease, paralyze, first strike, capture state, poison)
    if (Array.isArray(snapshot.diseaseChanges) && snapshot.diseaseChanges.length > 0) {
      for (const chg of snapshot.diseaseChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card || !card.counters) continue;
        if ((chg.newValue || 0) <= 0) {
          if (typeof card.counters.delete === "function") card.counters.delete("disease");
          else delete card.counters.disease;
        } else if (typeof card.counters.set === "function") {
          card.counters.set("disease", chg.newValue);
        } else {
          card.counters.disease = chg.newValue;
        }
        if (chg.newIsDiseased !== undefined) card.isDiseased = Boolean(chg.newIsDiseased);
        appliedAny = true;
      }
      reapplied.diseaseChanges = snapshot.diseaseChanges.map((c) => ({ ...c }));
    }

    if (Array.isArray(snapshot.poisonChanges) && snapshot.poisonChanges.length > 0) {
      for (const chg of snapshot.poisonChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card || !card.counters) continue;
        if ((chg.newValue || 0) <= 0) {
          if (typeof card.counters.delete === "function") card.counters.delete("poison");
          else delete card.counters.poison;
        } else if (typeof card.counters.set === "function") {
          card.counters.set("poison", chg.newValue);
        } else {
          card.counters.poison = chg.newValue;
        }
        if (chg.newIsPoisoned !== undefined) card.isPoisoned = Boolean(chg.newIsPoisoned);
        appliedAny = true;
      }
      reapplied.poisonChanges = snapshot.poisonChanges.map((c) => ({ ...c }));
    }

    if (Array.isArray(snapshot.paralyzeChanges) && snapshot.paralyzeChanges.length > 0) {
      for (const chg of snapshot.paralyzeChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card) continue;
        if (card.counters) {
          if ((chg.newValue || 0) <= 0) {
            if (typeof card.counters.delete === "function") card.counters.delete("paralyze");
            else delete card.counters.paralyze;
          } else if (typeof card.counters.set === "function") {
            card.counters.set("paralyze", chg.newValue);
          } else {
            card.counters.paralyze = chg.newValue;
          }
        }
        if (chg.newIsParalyzed !== undefined) card.isParalyzed = Boolean(chg.newIsParalyzed);
        if (chg.newParalyzeRounds !== undefined) card.paralyzeRounds = Number(chg.newParalyzeRounds || 0);
        if (chg.newParalyzePermanent !== undefined) card._paralyzePermanent = Boolean(chg.newParalyzePermanent);
        if (chg.newParalyzeDuration !== undefined) card._paralyzeDuration = chg.newParalyzeDuration || "";
        appliedAny = true;
      }
      reapplied.paralyzeChanges = snapshot.paralyzeChanges.map((c) => ({ ...c }));
    }

    if (Array.isArray(snapshot.firstStrikeChanges) && snapshot.firstStrikeChanges.length > 0) {
      for (const chg of snapshot.firstStrikeChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card) continue;
        card.hasFirstStrike = Boolean(chg.newHasFirstStrike);
        card._firstStrikeDuration = chg.newDuration || "";
        if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
        appliedAny = true;
      }
      reapplied.firstStrikeChanges = snapshot.firstStrikeChanges.map((c) => ({ ...c }));
    }

    if (Array.isArray(snapshot.captureStateChanges) && snapshot.captureStateChanges.length > 0) {
      for (const chg of snapshot.captureStateChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card) continue;
        card.isCaptured = Boolean(chg.newIsCaptured);
        appliedAny = true;
      }
      reapplied.captureStateChanges = snapshot.captureStateChanges.map((c) => ({ ...c }));
    }

    // 9. Replay Sprint D3 mutations (deactivatedArtifacts, siteAccess, useOtherEnhancements, taunt, sideBattle, hold, copy, redirect, phase, nested)
    if (Array.isArray(snapshot.deactivatedArtifacts) && snapshot.deactivatedArtifacts.length > 0) {
      for (const entry of snapshot.deactivatedArtifacts) {
        const card = entry?.cardId ? room.cardLookup?.get?.(entry.cardId) : null;
        if (!card) continue;
        card.isFaceUp = entry._reapplyIsFaceUp !== undefined ? Boolean(entry._reapplyIsFaceUp) : false;
        card.isFaceDown = entry._reapplyIsFaceDown !== undefined ? Boolean(entry._reapplyIsFaceDown) : true;
        appliedAny = true;
      }
      reapplied.deactivatedArtifacts = snapshot.deactivatedArtifacts.map((e) => ({ ...e }));
    }

    if (Array.isArray(snapshot.siteAccessChanges) && snapshot.siteAccessChanges.length > 0) {
      for (const chg of snapshot.siteAccessChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card) continue;
        card.hasSiteAccess = Boolean(chg.newHasSiteAccess);
        card._siteAccess = chg.newSiteAccess ? { ...chg.newSiteAccess } : null;
        if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
        appliedAny = true;
      }
      reapplied.siteAccessChanges = snapshot.siteAccessChanges.map((c) => ({ ...c }));
    }
    if (snapshot.stateSiteAccessChange) {
      room.state._activeSiteAccess = snapshot.stateSiteAccessChange.newValue
        ? { ...snapshot.stateSiteAccessChange.newValue }
        : null;
      reapplied.stateSiteAccessChange = { ...snapshot.stateSiteAccessChange };
      battlefieldAffected = true;
      appliedAny = true;
    }

    if (Array.isArray(snapshot.useOtherEnhancementsChanges) && snapshot.useOtherEnhancementsChanges.length > 0) {
      for (const chg of snapshot.useOtherEnhancementsChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card) continue;
        card._useOtherEnhancements = Array.isArray(chg.newEntries)
          ? chg.newEntries.map((e) => ({ ...e }))
          : undefined;
        appliedAny = true;
      }
      reapplied.useOtherEnhancementsChanges = snapshot.useOtherEnhancementsChanges.map((c) => ({ ...c }));
    }

    if (Array.isArray(snapshot.tauntChanges) && snapshot.tauntChanges.length > 0) {
      for (const chg of snapshot.tauntChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card) continue;
        card.isTaunted = Boolean(chg.newIsTaunted);
        card._taunt = chg.newTaunt ? { ...chg.newTaunt } : null;
        appliedAny = true;
      }
      reapplied.tauntChanges = snapshot.tauntChanges.map((c) => ({ ...c }));
    }

    if (snapshot.sideBattleState) {
      const sb = snapshot.sideBattleState;
      room.state._lastSideBattle = sb.newLastSideBattle ? { ...sb.newLastSideBattle } : null;
      for (const chg of sb.loserChanges || []) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (card) card.sideBattleLoser = Boolean(chg.newValue);
      }
      reapplied.sideBattleState = { ...sb };
      battlefieldAffected = true;
      appliedAny = true;
    }

    if (Array.isArray(snapshot.holdChanges) && snapshot.holdChanges.length > 0) {
      for (const chg of snapshot.holdChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card) continue;
        card.heldBy = chg.newHeldBy ?? null;
        card.attachedTo = chg.newAttachedTo ?? null;
        card.isHeld = Boolean(chg.newIsHeld);
        if (chg.newIsFaceDown !== undefined) card.isFaceDown = Boolean(chg.newIsFaceDown);
        if (chg.newIsFaceUp !== undefined) card.isFaceUp = Boolean(chg.newIsFaceUp);
        appliedAny = true;
      }
      reapplied.holdChanges = snapshot.holdChanges.map((c) => ({ ...c }));
    }

    if (Array.isArray(snapshot.copyChanges) && snapshot.copyChanges.length > 0) {
      for (const chg of snapshot.copyChanges) {
        const card = chg?.cardId ? room.cardLookup?.get?.(chg.cardId) : null;
        if (!card) continue;
        card._copiedAbilities = Array.isArray(chg.newCopiedAbilities)
          ? chg.newCopiedAbilities.map((e) => ({ ...e }))
          : undefined;
        if (chg.copiedAttributes) {
          card.inGameBrigade = chg.newBrigade || "";
          if (chg.newStrength !== undefined) card.Strength = chg.newStrength;
          if (chg.newToughness !== undefined) card.Toughness = chg.newToughness;
          if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
        }
        appliedAny = true;
      }
      reapplied.copyChanges = snapshot.copyChanges.map((c) => ({ ...c }));
    }

    if (snapshot.redirectRecord) {
      const rr = snapshot.redirectRecord;
      const targetItem = room.state.effectChronicle?.items?.find?.((it) => it?.id === rr.itemId);
      if (targetItem) {
        targetItem._redirectedByPlayerId = rr.newRedirectedBy || "";
        targetItem._redirectedTargetIds = Array.isArray(rr.newRedirectedTargets)
          ? [...rr.newRedirectedTargets]
          : undefined;
        appliedAny = true;
      }
      reapplied.redirectRecord = { ...rr };
    }

    if (snapshot.phaseChangeState) {
      const pc = snapshot.phaseChangeState;
      room.state.currentPhase = pc.newPhase;
      room.state._battleRestriction = pc.newBattleRestriction || "";
      room.state._pendingBeginNewPhase = pc.newPendingBeginNewPhase
        ? { ...pc.newPendingBeginNewPhase }
        : null;
      reapplied.phaseChangeState = { ...pc };
      battlefieldAffected = true;
      appliedAny = true;
    }

    for (const key of ["repeatedSnapshots", "copiedSnapshots", "activatedSnapshots", "replacementSnapshots"]) {
      const list = Array.isArray(snapshot[key]) ? snapshot[key] : [];
      if (list.length === 0) continue;
      const replayedList = [];
      for (const childSnap of list) {
        const res = this.reapplySnapshot(room, childSnap, actingPlayer, options);
        if (res.snapshot) replayedList.push(res.snapshot);
        if (res.applied) appliedAny = true;
        if (res.battlefieldAffected) battlefieldAffected = true;
      }
      reapplied[key] = replayedList;
    }

    return {
      applied: appliedAny,
      snapshot: reapplied,
      battlefieldAffected,
    };
  }

  /** @private */
  static _reapplyMovements(room, snapshot, movements, actingPlayer, options) {
    const movedCards = [];
    const touchedCollections = new Set();
    let battlefieldAffected = false;
    const bandByCardId = new Map(
      (Array.isArray(snapshot.bandedCards) ? snapshot.bandedCards : [])
        .filter((b) => b?.bandedCardId)
        .map((b) => [b.bandedCardId, b])
    );

    for (const move of movements) {
      if (!move || !move.cardId) continue;
      if (options.skipDivertedLostSouls && move.wasLostSoulDiversion) continue;
      if (options.restoreAsMuchAsPossible && move._revertedByLastRollback === false) continue;

      const card = room.cardLookup?.get(move.cardId);
      if (!card) continue;

      const targetZone = move._reapplyToZone || move.toZone;
      const isControllerChange = Boolean(move._reapplyToControllerId && card.controllerId !== move._reapplyToControllerId);
      if (!targetZone || (card.zone === targetZone && !isControllerChange)) continue;
      if (options.requireCurrentZoneMatch && move.fromZone && card.zone !== move.fromZone) continue;

      const fromZone = card.zone;
      const currentCtrl = (card.controllerId && room.state.players?.get(card.controllerId)) || actingPlayer;
      const fromColl = getZoneCollection(currentCtrl, room.state, fromZone);
      const fromIndex = fromColl?.findIndex ? fromColl.findIndex((c) => c.id === card.id) : -1;
      const preSnapshot = MoveCardSnapshotHelper.createSnapshot(card, fromZone, currentCtrl, fromIndex);

      const bandEntry = bandByCardId.get(move.cardId);
      const destOwnerId =
        move._reapplyToControllerId ||
        (bandEntry?.isTemporaryControl ? (snapshot.playerId || actingPlayer?.sessionId) : null) ||
        (PILE_ZONES.includes(targetZone) ? (card.originalOwnerId || card.ownerId) : null) ||
        move.destOwnerId ||
        move.ownerId ||
        actingPlayer?.sessionId;
      const destOwner = (destOwnerId && room.state.players?.get(destOwnerId)) || actingPlayer || currentCtrl;
      const targetIndex = options.restoreAsMuchAsPossible
        ? -1
        : (typeof move._reapplyToIndex === "number"
          ? move._reapplyToIndex
          : (typeof move.toIndex === "number" ? move.toIndex : -1));

      if (movements.length > 1) {
        if (fromColl) touchedCollections.add(fromColl);
        try {
          const toColl = getZoneCollection(destOwner, room.state, targetZone);
          if (toColl) touchedCollections.add(toColl);
        } catch (_e) {}
      }

      const restoreRes = restoreCardAtIndex(
        destOwner,
        room.state,
        room.cardLookup,
        move.cardId,
        fromZone,
        targetZone,
        targetIndex,
        move._reapplyToSnapshot || null,
        { clearLostSoulActions: false }
      );
      if (!restoreRes.restored) continue;

      const movedCard = restoreRes.movedCards?.[0] || room.cardLookup?.get(move.cardId);
      if (movedCard && (snapshot.action === AST_ACTIONS.BAND || bandEntry)) {
        movedCard.isBanded = true;
        movedCard.bandedTo = snapshot.leaderCardId || movedCard.bandedTo || "";
        if (bandEntry?.isTemporaryControl && (snapshot.playerId || actingPlayer?.sessionId)) {
          movedCard.controllerId = snapshot.playerId || actingPlayer.sessionId;
        }
      }

      if (fromZone === ZONES.BATTLEFIELD || targetZone === ZONES.BATTLEFIELD) {
        battlefieldAffected = true;
      }

      movedCards.push({
        cardId: move.cardId,
        name: movedCard?.Name || move.name || "",
        fromZone,
        toZone: targetZone,
        ownerId: move.ownerId || currentCtrl?.sessionId || "",
        previousControllerId: currentCtrl?.sessionId || move.previousControllerId || "",
        originalOwnerId: movedCard?.originalOwnerId || move.originalOwnerId || "",
        fromIndex,
        cardSnapshot: preSnapshot,
        _reapplyToZone: targetZone,
        _reapplyToIndex: targetIndex,
        _reapplyToControllerId: movedCard?.controllerId || destOwner?.sessionId || "",
        _reapplyToSnapshot: move._reapplyToSnapshot || null,
      });
    }

    if (movements.length > 1) {
      for (const coll of touchedCollections) {
        if (typeof coll?.clear === "function") {
          replaceArraySchemaOrder(coll, Array.from(coll));
        }
      }
    }

    return { movedCards, battlefieldAffected };
  }

  /** @private */
  static _reapplyModifications(room, mods, options = {}) {
    const applied = [];
    let battlefieldAffected = false;

    for (const mod of mods) {
      const card = mod?.cardId ? room.cardLookup?.get(mod.cardId) : null;
      if (!card || !card.counters) continue;
      if (options.restoreAsMuchAsPossible && !IN_PLAY_ZONES.has(card.zone)) continue;

      const sDelta = typeof mod.strengthDelta === "number" ? mod.strengthDelta : 0;
      const tDelta = typeof mod.toughnessDelta === "number" ? mod.toughnessDelta : 0;
      const isMap = typeof card.counters.get === "function";
      const hadStrengthMod = isMap
        ? card.counters.has("strength_mod")
        : Object.prototype.hasOwnProperty.call(card.counters, "strength_mod");
      const hadToughnessMod = isMap
        ? card.counters.has("toughness_mod")
        : Object.prototype.hasOwnProperty.call(card.counters, "toughness_mod");
      const prevStrengthMod = isMap ? (card.counters.get("strength_mod") || 0) : (card.counters.strength_mod || 0);
      const prevToughnessMod = isMap ? (card.counters.get("toughness_mod") || 0) : (card.counters.toughness_mod || 0);
      const newStrengthMod = prevStrengthMod + sDelta;
      const newToughnessMod = prevToughnessMod + tDelta;

      if (isMap) {
        card.counters.set("strength_mod", newStrengthMod);
        card.counters.set("toughness_mod", newToughnessMod);
      } else {
        card.counters.strength_mod = newStrengthMod;
        card.counters.toughness_mod = newToughnessMod;
      }

      if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;

      applied.push({
        cardId: card.id,
        name: card.Name || mod.name || "",
        strengthDelta: sDelta,
        toughnessDelta: tDelta,
        hadStrengthMod,
        hadToughnessMod,
        prevStrengthMod,
        prevToughnessMod,
        newStrengthMod,
        newToughnessMod,
      });
    }

    return { modifications: applied, battlefieldAffected };
  }

  /** @private */
  static _reapplyImmunityChanges(room, snapshot, options = {}) {
    const applied = [];
    let battlefieldAffected = false;

    for (const chg of snapshot.immunityChanges) {
      const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
      if (!card) continue;
      if (options.restoreAsMuchAsPossible && !BOARD_SURFACE_ZONES.has(card.zone)) continue;

      const nextState = chg._reapplyState || {
        isImmune: true,
        isProtected: true,
        protectionReason: snapshot._effect?.action || "protect",
        _protection: snapshot.protectionDef
          ? { ...snapshot.protectionDef, sourceCardId: snapshot.cardId || "" }
          : null,
      };

      applied.push({
        cardId: card.id,
        prevIsImmune: Boolean(card.isImmune),
        prevIsProtected: Boolean(card.isProtected),
        prevProtectionReason: card.protectionReason || "",
        prevProtection: card._protection ? { ...card._protection } : null,
        _reapplyState: {
          ...nextState,
          _protection: nextState._protection ? { ...nextState._protection } : null,
        },
      });

      card.isImmune = Boolean(nextState.isImmune);
      card.isProtected = Boolean(nextState.isProtected);
      card.protectionReason = nextState.protectionReason || "";
      card._protection = nextState._protection ? { ...nextState._protection } : null;

      if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
    }

    return { immunityChanges: applied, battlefieldAffected };
  }

  /** @private */
  static _reapplySetAsideChanges(room, changes, options = {}) {
    const applied = [];
    let battlefieldAffected = false;

    for (const chg of changes) {
      const card = chg?.cardId ? room.cardLookup?.get(chg.cardId) : null;
      if (!card) continue;
      if (options.restoreAsMuchAsPossible && !BOARD_SURFACE_ZONES.has(card.zone)) continue;

      const isMap = typeof card.counters?.get === "function";
      const hadCounter = isMap
        ? card.counters.has("setaside")
        : Object.prototype.hasOwnProperty.call(card.counters || {}, "setaside");
      const prevCounter = isMap ? (card.counters.get("setaside") || 0) : (card.counters?.setaside || 0);
      const nextState = chg._reapplyState || {
        isSetAside: true,
        setAsideRounds: chg.newSetAsideRounds || 1,
        setAsideCounter: chg.newSetAsideRounds || 1,
        hadSetAsideCounter: true,
      };

      applied.push({
        cardId: card.id,
        prevIsSetAside: Boolean(card.isSetAside),
        prevSetAsideRounds: card.setAsideRounds || 0,
        prevSetAsideCounter: prevCounter,
        hadSetAsideCounter: hadCounter,
        _reapplyState: { ...nextState },
      });

      card.isSetAside = Boolean(nextState.isSetAside);
      card.setAsideRounds = nextState.setAsideRounds || 0;
      if (card.counters) {
        if (nextState.hadSetAsideCounter === false && !nextState.setAsideCounter) {
          if (typeof card.counters.delete === "function") card.counters.delete("setaside");
          else delete card.counters.setaside;
        } else if (typeof card.counters.set === "function") {
          card.counters.set("setaside", nextState.setAsideCounter || 0);
        } else {
          card.counters.setaside = nextState.setAsideCounter || 0;
        }
      }

      if (card.zone === ZONES.BATTLEFIELD) battlefieldAffected = true;
    }

    return { setAsideChanges: applied, battlefieldAffected };
  }

  /** @private */
  static _reapplyInterruptRecord(room, snapshot, actingPlayer, options) {
    const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../services/AbilityExecutionLedger");
    const { InterruptFrameService } = require("../services/InterruptFrameService");
    const ids = Array.isArray(snapshot.interruptRecord?.suspendedExecIds)
      ? snapshot.interruptRecord.suspendedExecIds
      : [];
    const targets = ids
      .map((eid) => AbilityExecutionLedger.getById(room, eid))
      .filter((r) => r && (r.status === EXECUTION_STATUS.ACTIVE || r.status === EXECUTION_STATUS.COMPLETED));

    if (targets.length === 0) {
      return {
        interruptRecord: {
          frameId: null,
          suspendedExecIds: [],
          affectedExecs: [],
          reactivatedSnapshots: [],
        },
        battlefieldAffected: false,
      };
    }

    const revertRes = AbilityExecutionLedger.revertRecordsSimultaneously(room, targets, actingPlayer, {
      targetStatus: EXECUTION_STATUS.SUSPENDED,
      refundActivation: false,
      requireCurrentZoneMatch: true,
      skipDivertedLostSouls: true,
      refundReason: "interrupted",
      excludeCardIds: snapshot.cardId ? [snapshot.cardId] : [],
    });

    const frame = InterruptFrameService.openFrame(room, {
      sourceExecId: options.sourceExecId || "",
      sourceCardId: snapshot.cardId || "",
      controllerId: actingPlayer?.sessionId || snapshot.playerId || "",
      suspendedRecords: targets,
      pausedSuppressionIds: revertRes.removedSuppressionIds,
    });

    return {
      interruptRecord: {
        frameId: frame?.frameId || null,
        suspendedExecIds: targets.map((r) => r.execId),
        affectedExecs: revertRes.affectedExecs,
        reactivatedSnapshots: [],
      },
      battlefieldAffected: Boolean(revertRes.battlefieldAffected),
    };
  }

  /** @private */
  static _reapplyNegateRecord(room, snapshot, actingPlayer, options = {}) {
    const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../services/AbilityExecutionLedger");
    const { NegateHandler } = require("./handlers/NegateHandler");
    const { SpecialInitiativeRuleHelper } = require("../services/SpecialInitiativeRuleHelper");
    const { NegateStatusService } = require("../services/NegateStatusService");

    const origRecord = snapshot.negateRecord || {};
    const targetIdSet = new Set(
      (Array.isArray(origRecord.affectedExecs) ? origRecord.affectedExecs : [])
        .map((a) => a?.execId)
        .filter(Boolean)
    );

    // If a previously negated SI item settled into a live ledger record while this Negate was negated
    // (e.g. defender passed the re-triggered SI before Depth 4 reactivated this Negate), include it too.
    const siCtx = origRecord.negatedSiContext || null;
    if (siCtx?.siItem?.id) {
      const settledSiRecs = AbilityExecutionLedger.queryEntries(room, {
        cardId: siCtx.sourceCardId || undefined,
        statuses: [EXECUTION_STATUS.ACTIVE, EXECUTION_STATUS.COMPLETED],
      }).filter((r) => r && r.chronicleItemId === siCtx.siItem.id);
      for (const rec of settledSiRecs) {
        targetIdSet.add(rec.execId);
      }
    }

    const targets = Array.from(targetIdSet)
      .map((eid) => AbilityExecutionLedger.getById(room, eid))
      .filter(
        (r) =>
          r &&
          r.execId !== options.sourceExecId &&
          (r.status === EXECUTION_STATUS.ACTIVE || r.status === EXECUTION_STATUS.COMPLETED)
      );

    let revertRes = {
      affectedExecs: [],
      removedSuppressionIds: [],
      abortedFrameIds: [],
      reactivateExecIds: [],
      retriggerSiContexts: [],
      cancelRetriggeredSiContexts: [],
      battlefieldAffected: false,
    };
    let cascadeRes = {
      reactivatedSnapshots: [],
      retriggeredSiContexts: [],
      battlefieldAffected: false,
    };

    if (targets.length > 0) {
      revertRes = AbilityExecutionLedger.revertRecordsSimultaneously(room, targets, actingPlayer, {
        targetStatus: EXECUTION_STATUS.NEGATED,
        refundActivation: true,
        requireCurrentZoneMatch: true,
        skipDivertedLostSouls: true,
        refundReason: "negated",
      });
      cascadeRes = NegateHandler.applyNegateCascade(room, actingPlayer, revertRes, {
        sourceCardId: snapshot.cardId || "",
        sourceExecId: options.sourceExecId || "",
        visitedExecIds: options.visitedExecIds,
        cascadeDepth: Number(options.cascadeDepth || 0) + 1,
      });
    }

    // Re-negate the originally negated Special Initiative context (even if targets.length === 0)
    if (siCtx) {
      SpecialInitiativeRuleHelper.markSiNegated(room, siCtx, { skipHistory: true });
    }

    // Re-register ongoing/prevent suppression so card.isNegated and ongoing suppression restore cleanly
    let createdSuppressionId = null;
    if (origRecord.suppressionSpec) {
      createdSuppressionId = NegateHandler.registerSuppressionFromSpec(room, origRecord.suppressionSpec, targets);
    }

    NegateStatusService.sync(room);

    return {
      negateRecord: {
        affectedExecs: revertRes.affectedExecs,
        createdSuppressionId,
        suppressionSpec: origRecord.suppressionSpec || null,
        reactivatedSnapshots: cascadeRes.reactivatedSnapshots,
        abortedFrameIds: revertRes.abortedFrameIds,
        negatedSiContext: siCtx,
        retriggeredSiContexts: cascadeRes.retriggeredSiContexts,
      },
      battlefieldAffected: Boolean(revertRes.battlefieldAffected || cascadeRes.battlefieldAffected),
    };
  }
}

module.exports = { EffectMutationReapplier };

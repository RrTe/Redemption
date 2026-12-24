// server/src/services/BattleResolutionService.js
const { BattleCalculator } = require("../../../shared/BattleCalculator");
const { BATTLE_RESOLUTION_OUTCOME, BATTLE_RESCUE_SELECTION_ID } = require("../../../shared/battleConstants");
const { AST_ACTIONS, AST_MESSAGES } = require("../../../shared/astConstants");
const { SERVER_MESSAGES } = require("../../../shared/protocolConstants");
const { ZONES } = require("../../../shared/zones");
const { matchesTargetType } = require("../../../shared/cardHierarchy");
const { CombatClassifier } = require("../../../shared/rules/CombatClassifier");
const { ProtectionService } = require("../../../shared/rules/ProtectionService");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const { AdvantageEvaluator } = require("../ast/AdvantageEvaluator");
const { AttachedCardService } = require("../ast/AttachedCardService");
const { moveCard } = require("./cardService");
const { BattleService } = require("./BattleService");
const { BattleResolutionTriggerHelper } = require("./BattleResolutionTriggerHelper");
const { VictoryService } = require("./VictoryService");
const { formatCardLink } = require("../utils/gameLogFormatter");
const logger = require("../utils/logger");

const OUTCOME_LABELS = {
  [BATTLE_RESOLUTION_OUTCOME.HERO_WINS]: "Heroes win the battle",
  [BATTLE_RESOLUTION_OUTCOME.EVIL_WINS]: "Evil Characters win the battle",
  [BATTLE_RESOLUTION_OUTCOME.MUTUAL_DESTRUCTION]: "Battle ends in Mutual Destruction",
  [BATTLE_RESOLUTION_OUTCOME.MUTUAL_REMOVAL]: "Battle ends in Mutual Destruction (all characters removed)",
  [BATTLE_RESOLUTION_OUTCOME.STALEMATE]: "Battle ends in a Stalemate",
};

/**
 * Authoritative service executing Standard-mode Battle Resolution,
 * Type-1 Defender's Choice Lost Soul surrender, and phase completion.
 */
class BattleResolutionService {
  static _seq = 0;

  /**
   * Finds all Lost Souls in the defender's Land of Bondage that can be rescued
   * by at least one rescuing Hero without being blocked by ProtectionService.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} _attackerPlayer Attacking player state.
   * @param {object} defenderPlayer Defending player state.
   * @param {Array<object>} [rescuingHeroes=[]] Heroes involved in the battle.
   * @returns {Array<object>} Rescueable Lost Soul cards.
   */
  static findRescueableLostSouls(room, _attackerPlayer, defenderPlayer, rescuingHeroes = []) {
    const lobCards = Array.from(defenderPlayer?.[ZONES.LAND_OF_BONDAGE] || []);
    return lobCards.filter((card) => {
      if (!card || !AdvantageEvaluator.isLostSoulCard(card)) return false;
      if (Array.isArray(rescuingHeroes) && rescuingHeroes.length > 0) {
        return rescuingHeroes.some((hero) => {
          const zoneBlocked = ProtectionService.isZoneProtected(
            room,
            defenderPlayer,
            ZONES.LAND_OF_BONDAGE,
            hero,
            AST_ACTIONS.RESCUE,
            { room }
          );
          if (zoneBlocked) return false;
          return !ProtectionService.isProtected(card, hero, AST_ACTIONS.RESCUE, {
            room,
            actorCard: hero,
          });
        });
      }
      return !ProtectionService.isProtected(card, null, AST_ACTIONS.RESCUE, { room });
    });
  }

  /**
   * Moves a single rescued Lost Soul to the attacker's Land of Redemption,
   * updates redeemedSouls, logs the rescue, and checks the 5-soul win condition.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} attackerPlayer Attacking player state.
   * @param {object} defenderPlayer Defending player state.
   * @param {object} soulCard Lost Soul card being rescued.
   * @returns {{ rescuedCard: object, victory: object }} Rescue and victory outcome.
   */
  static executeLostSoulRescue(room, attackerPlayer, defenderPlayer, soulCard) {
    const attachedCards = AttachedCardService.collectAttachedCards(room, soulCard.id);
    const previousControllerId =
      soulCard.controllerId || defenderPlayer?.sessionId || soulCard.originalOwnerId || "";
    let movedSoul = null;

    if (room?.cardLookup?.has(soulCard.id)) {
      const moveRes = moveCard(
        attackerPlayer,
        room.state,
        room.cardLookup,
        soulCard.zone || ZONES.LAND_OF_BONDAGE,
        ZONES.LAND_OF_REDEMPTION,
        soulCard.id,
        1,
        { targetPlayerId: attackerPlayer.sessionId },
        "",
        "",
        { isAbilityAction: true }
      );
      movedSoul = moveRes?.movedCards?.[0] || null;
    } else {
      const lob = defenderPlayer?.[ZONES.LAND_OF_BONDAGE];
      const lor = attackerPlayer?.[ZONES.LAND_OF_REDEMPTION];
      const idx = lob ? lob.findIndex((c) => c.id === soulCard.id) : -1;
      if (idx !== -1 && lor) {
        const [spliced] = lob.splice(idx, 1);
        spliced.zone = ZONES.LAND_OF_REDEMPTION;
        spliced.controllerId = attackerPlayer.sessionId;
        spliced.isCaptured = false;
        lor.push(spliced);
        movedSoul = spliced;
      }
    }

    const rescuedCard = movedSoul || soulCard;
    AttachedCardService.handleMovedHost(room, rescuedCard, {
      toZone: ZONES.LAND_OF_REDEMPTION,
      destPlayer: attackerPlayer,
      action: AST_ACTIONS.RESCUE,
      attachedCards,
    });

    VictoryService.syncRedeemedSouls(attackerPlayer, { delta: 1 });
    if (room.state?.battle) {
      room.state.battle.rescueAlreadySucceeded = true;
    }

    if (typeof room.broadcastGameLog === "function") {
      room.broadcastGameLog(
        `${attackerPlayer.name} rescues ${formatCardLink(rescuedCard)} to their Land of Redemption.`
      );
    }

    const victory = VictoryService.checkVictory(room, {
      preferredWinnerId: attackerPlayer.sessionId,
      reason: "souls",
    });

    return { rescuedCard, previousControllerId, victory };
  }

  /**
   * Resolves the battle outcome at the end of Battle Phase, moves defeated/surviving cards,
   * and either advances to Discard, auto-rescues 1 Lost Soul, or prompts Defender for selection.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} state RoomState schema.
   * @param {object} player Active player triggering phase advance.
   * @param {() => void} onCompletePhaseAdvance Callback advancing phase to Discard.
   * @returns {object} Resolution status summary.
   */
  static resolveBattleAndAdvance(room, state, player, onCompletePhaseAdvance) {
    if (!room || !state) return { resolved: false };
    if (state.winnerId || room._pendingBattleResolution) {
      return { paused: Boolean(room._pendingBattleResolution) };
    }

    const battlefieldSnapshot = Array.from(state.battlefield || []);
    if (battlefieldSnapshot.length === 0 && !state.battle?.rescueAttemptOccurred) {
      onCompletePhaseAdvance();
      return { resolved: false, outcome: BATTLE_RESOLUTION_OUTCOME.NO_BATTLE };
    }

    const defenderId = BattleService.getDefenderSessionId(state);
    const resolution = BattleCalculator.resolveOutcome({
      battlefield: battlefieldSnapshot,
      activePlayerId: state.activePlayer,
      defenderPlayerId: defenderId,
      lastBattleCardPlayerId: state.lastBattleCardPlayerId || "",
      blockOccurred: Boolean(state.battle?.blockOccurred),
      rescueAttemptOccurred: Boolean(state.battle?.rescueAttemptOccurred),
      rescueAlreadySucceeded: Boolean(state.battle?.rescueAlreadySucceeded),
      battleType: BattleEntryTracker.getBattleType(state),
      battleChallengeDeclined: BattleEntryTracker.isBattleChallengeDeclined(state),
    });

    this._cleanupBattlefield(room, state, resolution);

    const attackerPlayer = state.players.get(state.activePlayer) || player;
    const defenderPlayer = defenderId ? state.players.get(defenderId) : null;

    if (!resolution.rescueAttemptSuccessful) {
      const deferred = BattleResolutionTriggerHelper.emitResolutionTriggers(room, {
        resolution,
        battlefieldSnapshot,
        attackerPlayer,
        defenderPlayer,
        rescuedSouls: [],
        onComplete: onCompletePhaseAdvance,
      });
      if (!deferred) onCompletePhaseAdvance();
      return { resolved: true, outcome: resolution.outcome, rescued: false };
    }

    if (!attackerPlayer || !defenderPlayer) {
      const deferred = BattleResolutionTriggerHelper.emitResolutionTriggers(room, {
        resolution,
        battlefieldSnapshot,
        attackerPlayer,
        defenderPlayer,
        rescuedSouls: [],
        onComplete: onCompletePhaseAdvance,
      });
      if (!deferred) onCompletePhaseAdvance();
      return { resolved: true, outcome: resolution.outcome, rescued: false };
    }

    const eligibleSouls = this.findRescueableLostSouls(
      room,
      attackerPlayer,
      defenderPlayer,
      resolution.rescuingHeroes
    );

    if (eligibleSouls.length === 0) {
      const totalDefenderSouls = Array.from(defenderPlayer[ZONES.LAND_OF_BONDAGE] || []).filter((c) =>
        AdvantageEvaluator.isLostSoulCard(c)
      ).length;
      if (totalDefenderSouls > 0 && typeof room.broadcastGameLog === "function") {
        room.broadcastGameLog("No Lost Soul could be rescued (all Lost Souls are protected from rescue).");
      }
      const deferred = BattleResolutionTriggerHelper.emitResolutionTriggers(room, {
        resolution,
        battlefieldSnapshot,
        attackerPlayer,
        defenderPlayer,
        rescuedSouls: [],
        onComplete: onCompletePhaseAdvance,
      });
      if (!deferred) onCompletePhaseAdvance();
      return { resolved: true, outcome: resolution.outcome, rescued: false, eligibleCount: 0 };
    }

    if (eligibleSouls.length === 1) {
      const { rescuedCard, previousControllerId, victory } = this.executeLostSoulRescue(room, attackerPlayer, defenderPlayer, eligibleSouls[0]);
      if (victory.ended) {
        BattleService.reset(room);
      } else {
        const deferred = BattleResolutionTriggerHelper.emitResolutionTriggers(room, {
          resolution,
          battlefieldSnapshot,
          attackerPlayer,
          defenderPlayer,
          rescuedSouls: rescuedCard ? [rescuedCard] : [],
          rescuedSoulControllers: rescuedCard && previousControllerId
            ? { [rescuedCard.id]: previousControllerId }
            : null,
          onComplete: onCompletePhaseAdvance,
        });
        if (!deferred) onCompletePhaseAdvance();
      }
      return {
        resolved: true,
        outcome: resolution.outcome,
        rescued: true,
        eligibleCount: 1,
        gameEnded: victory.ended,
      };
    }

    // Multiple rescueable Lost Souls -> pause battle -> discard and prompt Defender (Type I Defender's Choice)
    BattleService.recalculate(room);
    const survivingHeroId =
      resolution.rescuingHeroes.find((h) => resolution.survivingCharacterIds.has(h.id))?.id || "";

    room._pendingBattleResolution = {
      itemId: `battle_res_${Date.now()}_${++this._seq}`,
      abilityId: BATTLE_RESCUE_SELECTION_ID,
      attackerId: attackerPlayer.sessionId,
      defenderId: defenderPlayer.sessionId,
      selectingPlayerId: defenderPlayer.sessionId,
      eligibleCardIds: eligibleSouls.map((c) => c.id),
      sourceCardId: survivingHeroId,
      promptText: "Rescue successful! Select a Lost Soul from your Land of Bondage to surrender.",
      resolution,
      battlefieldSnapshot,
      createdAt: Date.now(),
    };

    this._sendRescueSelectionPrompt(room, room._pendingBattleResolution);
    this._notifyPendingSelection(room, attackerPlayer, defenderPlayer);

    logger.info(
      `[BattleResolutionService] Paused battle -> discard for Defender '${defenderPlayer.sessionId}' to choose 1 of ${eligibleSouls.length} Lost Souls.`
    );
    return {
      resolved: true,
      paused: true,
      outcome: resolution.outcome,
      eligibleCount: eligibleSouls.length,
    };
  }

  /**
   * Handles Defender's `SELECT_TARGET` submission for a paused Battle Resolution rescue.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {import('colyseus').Client} client Submitting client.
   * @param {object} message SelectTargetMessage payload.
   * @returns {{ handled: boolean, valid: boolean, gameEnded?: boolean }}
   */
  static completePendingRescueSelection(room, client, message) {
    const pending = room?._pendingBattleResolution;
    if (!pending || !room.state || room.state.winnerId) {
      return { handled: false, valid: false };
    }

    if (client?.sessionId !== pending.selectingPlayerId) {
      logger.warn(
        `[BattleResolutionService] Client '${client?.sessionId}' attempted to resolve Defender's rescue selection owned by '${pending.selectingPlayerId}'.`
      );
      return { handled: true, valid: false };
    }

    if (message?.itemId && message.itemId !== pending.itemId) {
      logger.warn(`[BattleResolutionService] Mismatched itemId '${message.itemId}' for pending battle rescue.`);
      return { handled: true, valid: false };
    }

    if (message?.cancelled) {
      logger.warn("[BattleResolutionService] Defender attempted to cancel mandatory Lost Soul surrender; re-sending prompt.");
      this._sendRescueSelectionPrompt(room, pending);
      return { handled: true, valid: false };
    }

    const selectedIds = Array.isArray(message?.selectedCardIds) ? message.selectedCardIds : [];
    if (selectedIds.length !== 1 || !pending.eligibleCardIds.includes(selectedIds[0])) {
      logger.warn("[BattleResolutionService] Invalid Lost Soul selection submitted:", selectedIds);
      this._sendRescueSelectionPrompt(room, pending);
      return { handled: true, valid: false };
    }

    const attackerPlayer = room.state.players.get(pending.attackerId);
    const defenderPlayer = room.state.players.get(pending.defenderId);
    const chosenSoul = Array.from(defenderPlayer?.[ZONES.LAND_OF_BONDAGE] || []).find(
      (c) => c.id === selectedIds[0]
    );

    if (!attackerPlayer || !defenderPlayer || !chosenSoul) {
      logger.warn("[BattleResolutionService] Chosen Lost Soul or player missing; clearing stale battle resolution.");
      room._pendingBattleResolution = null;
      if (attackerPlayer) {
        const { PhaseTransitionService } = require("./PhaseTransitionService");
        PhaseTransitionService.completePhaseAdvance(room, room.state, attackerPlayer);
      }
      return { handled: true, valid: false };
    }

    room._pendingBattleResolution = null;
    const { rescuedCard, previousControllerId, victory } = this.executeLostSoulRescue(room, attackerPlayer, defenderPlayer, chosenSoul);
    if (victory.ended) {
      BattleService.reset(room);
      return { handled: true, valid: true, gameEnded: true };
    }

    const advancePhase = () => {
      const { PhaseTransitionService } = require("./PhaseTransitionService");
      PhaseTransitionService.completePhaseAdvance(room, room.state, attackerPlayer);
    };
    const deferred = BattleResolutionTriggerHelper.emitResolutionTriggers(room, {
      resolution: pending.resolution,
      battlefieldSnapshot: pending.battlefieldSnapshot || [],
      attackerPlayer,
      defenderPlayer,
      rescuedSouls: rescuedCard ? [rescuedCard] : [],
      rescuedSoulControllers: rescuedCard && previousControllerId
        ? { [rescuedCard.id]: previousControllerId }
        : null,
      onComplete: advancePhase,
    });
    if (!deferred) {
      advancePhase();
    }
    return { handled: true, valid: true, gameEnded: false };
  }

  /**
   * Re-emits a paused Defender's Choice Lost Soul prompt if the selecting player reconnects.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active room.
   * @param {import('colyseus').Client} client Reconnected client.
   * @returns {boolean} True if a battle resolution prompt was resent.
   */
  static resendPendingPrompt(room, client) {
    const pending = room?._pendingBattleResolution;
    if (!pending || !client?.sessionId || pending.selectingPlayerId !== client.sessionId) {
      return false;
    }

    const defender = room.state?.players?.get(pending.defenderId);
    const activeLobIds = new Set(Array.from(defender?.[ZONES.LAND_OF_BONDAGE] || []).map((c) => c.id));
    pending.eligibleCardIds = pending.eligibleCardIds.filter((id) => activeLobIds.has(id));

    if (pending.eligibleCardIds.length === 0) {
      room._pendingBattleResolution = null;
      const attackerPlayer = room.state?.players?.get(pending.attackerId);
      if (attackerPlayer && !room.state?.winnerId) {
        const { PhaseTransitionService } = require("./PhaseTransitionService");
        PhaseTransitionService.completePhaseAdvance(room, room.state, attackerPlayer);
      }
      return false;
    }

    this._sendRescueSelectionPrompt(room, pending, client);
    return true;
  }

  /**
   * Applies Step 2 and Step 7 battlefield cleanup: discards defeated characters and uncarried
   * battle enhancements, and returns surviving characters, carried weapons, and Sites to Territory.
   *
   * @private
   */
  static _cleanupBattlefield(room, state, resolution) {
    const snapshot = Array.from(state.battlefield || []);
    if (snapshot.length === 0) return;

    const snapshotIds = new Set(snapshot.map((c) => c.id));
    for (const card of snapshot) {
      if (card.isBanded) {
        card.isBanded = false;
        card.bandedTo = "";
        if (card.originalOwnerId && card.controllerId !== card.originalOwnerId) {
          card.controllerId = card.originalOwnerId;
        }
      }
      if ((card.isImmune || card.isProtected) && (!card._protection || card._protection.duration !== "permanent")) {
        card.isImmune = false;
        card.isProtected = false;
        card.protectionReason = "";
        card._protection = null;
      }
      if (card.hasFirstStrike && card._firstStrikeDuration !== "permanent") {
        card.hasFirstStrike = false;
        card._firstStrikeDuration = "";
      }
      if (card._siteAccess && card._siteAccess.duration === "until_end_of_battle") {
        card.hasSiteAccess = false;
        card._siteAccess = null;
      }
      if (card._taunt && card._taunt.duration === "until_end_of_battle") {
        card.isTaunted = false;
        card._taunt = null;
      }
      if (Array.isArray(card._useOtherEnhancements)) {
        const kept = card._useOtherEnhancements.filter((e) => e && e.duration !== "until_end_of_battle");
        card._useOtherEnhancements = kept.length > 0 ? kept : undefined;
      }
    }

    let discardedCount = 0;
    let returnedCount = 0;

    for (const card of snapshot) {
      const ownerId = card.originalOwnerId || card.ownerId || card.controllerId;
      const owner = state.players?.get ? state.players.get(ownerId) : state.players?.[ownerId];
      if (!owner) continue;

      const isDefeatedChar = resolution.defeatedCharacterIds.has(card.id);
      if (isDefeatedChar) {
        const { AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
        const { ReplacementEffectService } = require("./ReplacementEffectService");
        const replRes = ReplacementEffectService.interceptTargets(
          room,
          owner,
          [{ card, owner }],
          () => [AST_TRIGGER_EVENTS.WOULD_BE_DEFEATED, AST_TRIGGER_EVENTS.WOULD_BE_DISCARDED],
          { item: null, sourceCard: null, originalAction: AST_ACTIONS.DISCARD, options: { nonInteractiveOnly: true } }
        );
        if (replRes.remainingTargets.length === 0) {
          if (replRes.logEntries.length > 0 && typeof room.broadcastGameLog === "function") {
            replRes.logEntries.forEach((msg) => room.broadcastGameLog(msg));
          }
          continue;
        }
      }
      const isSurvivingChar = resolution.survivingCharacterIds.has(card.id);
      const isEnh =
        CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card);
      const isCarriedWeapon =
        isEnh &&
        BattleService.isWeaponEnhancement(card) &&
        card.attachedTo &&
        resolution.survivingCharacterIds.has(card.attachedTo);
      const isSite = matchesTargetType(card, "site", card.inGameType || card.Type || "");

      const targetZone =
        !isDefeatedChar && (isSurvivingChar || isCarriedWeapon || isSite)
          ? ZONES.TERRITORY
          : ZONES.DISCARD;
      const preservedAttachTo = isCarriedWeapon ? card.attachedTo : null;

      const externalAttached = isDefeatedChar
        ? AttachedCardService.collectAttachedCards(room, card.id).filter((att) => !snapshotIds.has(att.id))
        : [];

      if (room?.cardLookup?.has(card.id)) {
        moveCard(
          owner,
          state,
          room.cardLookup,
          ZONES.BATTLEFIELD,
          targetZone,
          card.id,
          1,
          { targetPlayerId: owner.sessionId },
          "",
          "",
          { isAbilityAction: true }
        );
        const updatedCard = room.cardLookup.get(card.id);
        if (updatedCard) {
          updatedCard.attachedTo = preservedAttachTo;
        }
      } else {
        const idx = state.battlefield.findIndex((c) => c.id === card.id);
        if (idx !== -1) {
          const [removed] = state.battlefield.splice(idx, 1);
          removed.zone = targetZone;
          removed.controllerId = owner.sessionId;
          removed.attachedTo = preservedAttachTo;
          if (owner[targetZone]) owner[targetZone].push(removed);
        }
      }

      if (externalAttached.length > 0) {
        const movedDefeated = room?.cardLookup?.get(card.id) || card;
        AttachedCardService.handleMovedHost(room, movedDefeated, {
          toZone: ZONES.DISCARD,
          destPlayer: owner,
          attachedCards: externalAttached,
        });
      }

      if (targetZone === ZONES.DISCARD) discardedCount++;
      else returnedCount++;
    }

    const label = OUTCOME_LABELS[resolution.outcome];
    if (label && typeof room.broadcastGameLog === "function") {
      room.broadcastGameLog(
        `${label} (${discardedCount} discarded, ${returnedCount} returned to territory).`
      );
    }
  }

  /** @private */
  static _sendRescueSelectionPrompt(room, pending, targetClientOverride = null) {
    const client =
      targetClientOverride || room.clients?.find((c) => c.sessionId === pending.selectingPlayerId);
    if (!client || typeof client.send !== "function") return;

    client.send(AST_MESSAGES.REQUEST_TARGET_SELECTION, {
      abilityId: pending.abilityId,
      itemId: pending.itemId,
      sourceCardId: pending.sourceCardId || undefined,
      action: "rescue",
      promptText: pending.promptText,
      targetType: "card",
      targetZone: ZONES.LAND_OF_BONDAGE,
      isPileTarget: false,
      eligibleCardIds: [...pending.eligibleCardIds],
      eligiblePiles: [],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    });
  }

  /** @private */
  static _notifyPendingSelection(room, attackerPlayer, defenderPlayer) {
    const defenderClient = room.clients?.find((c) => c.sessionId === defenderPlayer.sessionId);
    if (defenderClient && typeof defenderClient.send === "function") {
      defenderClient.send(SERVER_MESSAGES.GAME_TOAST, {
        message: "Rescue successful! Select a Lost Soul to surrender.",
        type: "info",
      });
    }
    const attackerClient = room.clients?.find((c) => c.sessionId === attackerPlayer.sessionId);
    if (attackerClient && typeof attackerClient.send === "function") {
      attackerClient.send(SERVER_MESSAGES.GAME_TOAST, {
        message: `Rescue successful! Waiting for ${defenderPlayer.name || "Opponent"} to surrender a Lost Soul...`,
        type: "info",
      });
    }
  }
}

module.exports = { BattleResolutionService };

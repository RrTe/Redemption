// server/src/services/BattleService.js
const { BattleCalculator } = require("../../../shared/BattleCalculator");
const { CombatClassifier } = require("../../../shared/rules/CombatClassifier");
const { BATTLE_STATE_REASON, BATTLE_TYPES } = require("../../../shared/battleConstants");
const { matchesTargetType } = require("../../../shared/cardHierarchy");
const { ZONES } = require("../../../shared/zones");
const { PHASES } = require("../../../shared/phases");
const { formatCardLink } = require("../utils/gameLogFormatter");
const { MoveCardSnapshotHelper } = require("../commands/MoveCardSnapshotHelper");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const logger = require("../utils/logger");

/**
 * Service orchestrating live battle calculations, tracking battle entrance,
 * and synchronizing BattleState schema properties across clients.
 */
class BattleService {
  /**
   * Finds the opponent (defender) session ID relative to the active player.
   *
   * @param {object} state RoomState instance.
   * @returns {string} Defender session ID or empty string.
   */
  static getDefenderSessionId(state) {
    if (!state || !state.players) return "";
    for (const sessionId of state.players.keys()) {
      if (sessionId !== state.activePlayer) {
        return sessionId;
      }
    }
    return "";
  }

  /**
   * Records a character entering the Field of Battle in BattleEntryTracker and registers
   * the entry with any active Undo transaction.
   *
   * @param {any} room GameRoom instance.
   * @param {object} player Acting/controlling player.
   * @param {object} card Card entering battle.
   * @param {string} fromZone Source zone.
   * @param {string} toZone Destination zone.
   * @param {string|null} [viaEffect=null] AST battle entry effect verb if applicable.
   * @param {object} [options={}] Optional flags (`isMovingBetweenBattles`).
   * @returns {object|null} Recorded entry metadata or null for non-characters/same-zone moves.
   */
  static recordCharacterEnteredBattle(
    room,
    player,
    card,
    fromZone,
    toZone,
    viaEffect = null,
    options = {}
  ) {
    if (!room?.state || !card || toZone !== ZONES.BATTLEFIELD) return null;
    const isChar = CombatClassifier.isHero(card) || CombatClassifier.isEvilCharacter(card);
    if (!isChar) return null;

    const playerId = player?.sessionId || card.controllerId;
    const rec = BattleEntryTracker.recordBattleEntry(room.state, {
      card,
      playerId,
      fromZone,
      toZone,
      viaEffect,
      isMovingBetweenBattles: Boolean(options.isMovingBetweenBattles),
    });
    if (rec?.entryId && room?._undoTxStack?.length > 0) {
      const { ChronicleRollbackService } = require("./ChronicleRollbackService");
      ChronicleRollbackService.recordBattleEntry(room, rec.entryId);
    }
    return rec;
  }

  /**
   * Handles a card entering battle. Updates last card played tracker and triggers recalculation.
   * Dominants or moves outside ZONES.BATTLEFIELD never count as cards played in battle.
   *
   * @param {any} room GameRoom instance.
   * @param {object} player Acting player.
   * @param {object} card Card instance entering battle.
   * @param {string} toZone Destination zone.
   * @param {object} [options={}] Optional flags (`fromZone`, `viaEffect`, `entryAlreadyRecorded`).
   */
  static onCardEnteredBattle(room, player, card, toZone, options = {}) {
    if (!room || !room.state || toZone !== ZONES.BATTLEFIELD) {
      return;
    }

    const stillInBattle = Boolean(
      card?.id && Array.from(room.state.battlefield || []).some((c) => c.id === card.id)
    );
    if (!stillInBattle) {
      this.recalculate(room);
      return;
    }

    // Dominants are never played "in battle"
    const typeStr = (card?.inGameType || card?.Type || "").toString().toLowerCase();
    const isDominant = typeStr.includes("dominant") || (card?.Identifier || "").toLowerCase().includes("dominant");

    if (isDominant) {
      logger.debug(
        `[BattleService] Dominant '${card?.Name}' played during battle; does NOT count as played in battle.`
      );
      this.recalculate(room);
      return;
    }

    const playerId = player?.sessionId || card?.controllerId;
    const activePlayerId = room.state.activePlayer;
    const defenderId = this.getDefenderSessionId(room.state);
    const isChar = Boolean(
      card?.IsCharacter ||
      typeStr.includes("character") ||
      typeStr.includes("hero")
    );
    if (isChar && !options.entryAlreadyRecorded) {
      this.recordCharacterEnteredBattle(
        room,
        player,
        card,
        options.fromZone || "",
        toZone,
        options.viaEffect || null,
        options
      );
    }
    if (isChar && room.state.battle) {
      if (playerId === activePlayerId) {
        room.state.battle.rescueAttemptOccurred = true;
      } else if (playerId === defenderId) {
        room.state.battle.blockOccurred = true;
        logger.info(
          `[BattleService] Blocker '${card?.Name}' entered battle for defender '${defenderId}'. Set blockOccurred = true.`
        );
      }
    }

    if (playerId) {
      room.state.lastBattleCardPlayerId = playerId;
      logger.info(
        `[BattleService] Last card played in battle set to '${playerId}' (${card?.Name || card?.id}).`
      );

      if (room.state.battle) {
        room.state.battle.initiativeOverridePlayerId = "";
        room.state.battle.blockDeclined = false;
        room.state.battle.consecutivePasses = 0;
        if (room.state.battle.specialInitiativePlayerId === playerId) {
          room.state.battle.specialInitiativePlayerId = "";
          logger.info(
            `[BattleService] Special Initiative fulfilled by '${playerId}'. Cleared specialInitiativePlayerId.`
          );
        }
      }
    }

    const isArena = Boolean(room.state.isArenaMode ?? room.state.isSandboxMode);
    if (!isArena && !(room._isReactivatingEffects > 0)) {
      const { NegateSuppressionService } = require("./NegateSuppressionService");
      NegateSuppressionService.applySuppressionsToCard(room, card);
    }

    this.recalculate(room);

    if (!isArena && !(room._isReactivatingEffects > 0) && isChar && !options.deferTriggerEvents) {
      const { BattleActivationOrderService } = require("./BattleActivationOrderService");
      BattleActivationOrderService.emitStep6BattleStatusTriggers(room, player, [card], {
        deferToPending: Boolean(options.deferStep6ToPending),
      });
    }
  }

  /**
   * Returns true if a card is a Lost Soul.
   *
   * @param {object} card Card instance.
   * @returns {boolean} True when card type indicates a Lost Soul.
   */
  static isLostSoulCard(card) {
    if (!card) return false;
    const typeStr = (card.inGameType || card.Type || "").toString().toLowerCase();
    return Boolean(card.isLostSoul) || typeStr.includes("lost soul");
  }

  /**
   * Recalculates the active battle when cards enter `land_of_bondage` during Battle Phase
   * so a `battle_challenge` immediately transitions into a `rescue_attempt` once a Lost Soul
   * becomes accessible (REG v11.1.0 lines 3307-3309, e.g. Generations of Priests).
   *
   * @param {any} room GameRoom instance.
   * @param {Array<object>} movedDescriptors Moved card descriptors (`{ toZone, cardId }`).
   * @returns {boolean} True if recalculation ran.
   */
  static syncBattleTypeOnLostSoulMove(room, movedDescriptors) {
    const state = room?.state;
    if (!state || state.currentPhase !== PHASES.BATTLE || !state.battle) return false;
    if (!Array.isArray(movedDescriptors) || movedDescriptors.length === 0) return false;
    const touchesLob = movedDescriptors.some((d) => {
      if (!d) return false;
      const toZone = d.toZone || d.zone;
      if (toZone !== ZONES.LAND_OF_BONDAGE) return false;
      const card = d.cardId ? room.cardLookup?.get?.(d.cardId) : d;
      return !card || this.isLostSoulCard(card);
    });
    if (!touchesLob) return false;
    this.recalculate(room);
    return true;
  }

  /**
   * Determines whether a card is a Weapon-class Enhancement.
   *
   * @param {object} card Card instance.
   * @returns {boolean} True if the card is a weapon enhancement.
   */
  static isWeaponEnhancement(card) {
    if (!card) return false;
    if (!CombatClassifier.isGoodEnhancement(card) && !CombatClassifier.isEvilEnhancement(card)) {
      return false;
    }
    const cardClass = (card.Class || "").toString().toLowerCase();
    const identifier = (card.Identifier || "").toString().toLowerCase();
    return cardClass.includes("weapon") || identifier.includes("weapon");
  }

  /**
   * Enforces the 5th Edition Rulebook / REG state-based rule:
   * "If at any point an Enhancement in battle does not have a character brigade in battle
   * to use it, the Enhancement is immediately discarded."
   *
   * @param {any} roomOrState GameRoom instance or RoomState schema.
   * @returns {Array<object>} Discarded enhancement cards.
   */
  static discardOrphanedEnhancements(roomOrState) {
    const room = roomOrState?.state ? roomOrState : null;
    const state = roomOrState?.state || roomOrState;
    if (!state || !state.battlefield || state.battlefield.length === 0) return [];

    const isArena = Boolean(state.isArenaMode ?? state.isSandboxMode);
    if (isArena) return [];

    const activePlayerId = state.activePlayer || "";
    const currentSnapshot = Array.from(state.battlefield);
    const heroesInBattle = currentSnapshot.filter(
      (c) => c.controllerId === activePlayerId && CombatClassifier.isHero(c)
    );
    const ecsInBattle = currentSnapshot.filter(
      (c) => c.controllerId !== activePlayerId && CombatClassifier.isEvilCharacter(c)
    );

    const discardedEnhancements = [];

    for (const card of currentSnapshot) {
      const isGE = CombatClassifier.isGoodEnhancement(card);
      const isEE = CombatClassifier.isEvilEnhancement(card);
      if (!isGE && !isEE) continue;

      const isResolvingInChronicle = Boolean(
        state.effectChronicle?.items?.some((item) => item.cardId === card.id)
      );
      const isSpecialInitPlayer = Boolean(
        state.battle?.specialInitiativePlayerId &&
        state.battle.specialInitiativePlayerId === card.controllerId
      );
      if (isResolvingInChronicle || isSpecialInitPlayer) continue;

      const relevantChars = isGE ? heroesInBattle : ecsInBattle;
      const hasMatchingChar = relevantChars.some((ch) =>
        CombatClassifier.canEnhancementMatchCharacter(card, ch)
      );

      if (!hasMatchingChar && this.discardEnhancementFromBattle(roomOrState, card)) {
        discardedEnhancements.push(card);
      }
    }

    return discardedEnhancements;
  }

  /**
   * Moves an orphaned Enhancement from the Battlefield to its owner's Discard pile
   * with Chronicle undo tracking and game log output.
   *
   * @param {any} roomOrState GameRoom instance or RoomState schema.
   * @param {object} card Enhancement card currently in battle.
   * @returns {boolean} True if the card was discarded from battlefield.
   */
  static discardEnhancementFromBattle(roomOrState, card) {
    const room = roomOrState?.state ? roomOrState : null;
    const state = roomOrState?.state || roomOrState;
    if (!state || !state.battlefield || !card) return false;

    const fromIndex = state.battlefield.findIndex((c) => c.id === card.id);
    if (fromIndex === -1 && card.zone !== ZONES.BATTLEFIELD) return false;

    const { moveCard } = require("./cardService");
    const ownerId = card.originalOwnerId || card.ownerId || card.controllerId;
    const owner = state.players?.get ? state.players.get(ownerId) : state.players?.[ownerId];
    const previousControllerId = card.controllerId || ownerId;
    const cardSnapshot = MoveCardSnapshotHelper.createSnapshot(
      card,
      ZONES.BATTLEFIELD,
      owner || { sessionId: previousControllerId },
      fromIndex
    );

    if (room?._undoTxStack?.length > 0) {
      const { ChronicleRollbackService } = require("./ChronicleRollbackService");
      ChronicleRollbackService.recordOrphanedDiscard(room, {
        cardId: card.id,
        name: card.Name,
        fromZone: ZONES.BATTLEFIELD,
        toZone: ZONES.DISCARD,
        ownerId,
        previousControllerId,
        fromIndex,
        cardSnapshot,
      });
    }

    if (owner && room?.cardLookup) {
      moveCard(
        owner,
        state,
        room.cardLookup,
        ZONES.BATTLEFIELD,
        ZONES.DISCARD,
        card.id,
        1,
        {},
        "",
        "",
        { isAbilityAction: true }
      );
    } else {
      const idx = state.battlefield.findIndex((c) => c.id === card.id);
      if (idx !== -1) {
        const [removed] = state.battlefield.splice(idx, 1);
        removed.zone = ZONES.DISCARD;
        if (removed.attachedTo) removed.attachedTo = null;
        if (owner && owner[ZONES.DISCARD]) {
          owner[ZONES.DISCARD].push(removed);
        }
      }
    }

    const cardLabel = card?.Name || "Enhancement";
    logger.info(`[BattleService] ${cardLabel} is discarded (no character with matching brigade in battle).`);
    if (typeof room?.broadcastGameLog === "function") {
      const cardLink = card ? formatCardLink(card) : "Enhancement";
      room.broadcastGameLog(`${cardLink} is discarded (no character with matching brigade in battle).`);
    }
    return true;
  }

  /**
   * Evaluates whether at least one attacking Hero in battle currently has access
   * to at least one Lost Soul in the defender's Land of Bondage (REG p. 94).
   *
   * @param {object} state RoomState schema.
   * @param {string} activePlayerId Attacking player session ID.
   * @param {string} defenderPlayerId Defending player session ID.
   * @param {Array<object>} [heroesInBattle=[]] Attacking Heroes on the battlefield.
   * @param {Array<object>} [battlefieldList=[]] All cards currently on the battlefield.
   * @returns {boolean} True when the battle qualifies as a Rescue Attempt.
   */
  static hasLostSoulAccess(
    state,
    activePlayerId,
    defenderPlayerId,
    heroesInBattle = [],
    battlefieldList = []
  ) {
    if (!state || !defenderPlayerId) return false;
    const defender = state.players?.get
      ? state.players.get(defenderPlayerId)
      : state.players?.[defenderPlayerId];
    if (!defender) return false;

    const lobCards = Array.from(defender[ZONES.LAND_OF_BONDAGE] || []);
    const lostSouls = lobCards.filter((c) => {
      if (!c) return false;
      const t = (c.inGameType || c.Type || "").toString().toLowerCase();
      return t.includes("lost soul");
    });
    if (lostSouls.length === 0) return false;

    const territoryCards = Array.from(defender[ZONES.TERRITORY] || []);
    const defenderSites = [...territoryCards, ...lobCards].filter((c) =>
      c && matchesTargetType(c, "site", c.inGameType || c.Type || "")
    );
    const battlefieldSites = battlefieldList.filter((c) =>
      c && matchesTargetType(c, "site", c.inGameType || c.Type || "")
    );

    const isWildBrigade = (b) => b === "multi" || b === "rainbow" || b === "colorless";
    const brigadesMatch = (listA, listB) => {
      if (listA.length === 0 || listB.length === 0) return false;
      if (listA.some(isWildBrigade) || listB.some(isWildBrigade)) return true;
      return listA.some((b) => listB.includes(b));
    };

    const hasHeroSiteAccess = (hero) => {
      if (!hero) return false;
      if (hero.hasSiteAccess || hero._siteAccess) return true;
      if (hero.templateId) {
        try {
          const { AbilityLookup } = require("../ast/AbilityLookup");
          if (AbilityLookup.hasLogic(hero.templateId)) {
            const abilities = AbilityLookup.resolveAbilities(hero.templateId, {
              inGameType: hero.inGameType,
              inGameAlignment: hero.inGameAlignment,
              isStarCard: hero.IsStarCard,
              card: hero,
              includePassiveModifiers: true,
            });
            if (
              Array.isArray(abilities) &&
              abilities.some((ab) => {
                const id = String(ab?.ability_id || "").toLowerCase();
                if (id.includes("site_access") && !id.includes("negate")) return true;
                return Array.isArray(ab?.effects) && ab.effects.some(
                  (e) => String(e?.action || "").toLowerCase() === "site_access"
                );
              })
            ) {
              return true;
            }
          }
        } catch {
          // Ignore lookup failures in minimal mock states
        }
      }
      return false;
    };

    const anySiteAccessActive =
      Boolean(state._activeSiteAccess) ||
      (Array.isArray(heroesInBattle) && heroesInBattle.some(hasHeroSiteAccess));
    const heroBrigadeSets = (Array.isArray(heroesInBattle) ? heroesInBattle : []).map((h) =>
      CombatClassifier.getBrigades(h)
    );
    const bfSiteBrigadeSets = battlefieldSites.map((s) => CombatClassifier.getBrigades(s));

    for (const soul of lostSouls) {
      const occupyingSites = defenderSites.filter(
        (site) => soul.attachedTo === site.id || site.attachedTo === soul.id
      );
      if (occupyingSites.length === 0) {
        return true; // Unoccupied Lost Soul is accessible
      }
      if (anySiteAccessActive) {
        return true;
      }
      for (const site of occupyingSites) {
        const siteBrigades = CombatClassifier.getBrigades(site);
        if (heroBrigadeSets.some((hb) => brigadesMatch(hb, siteBrigades))) {
          return true;
        }
        if (
          battlefieldSites.some(
            (bfs) =>
              bfs.id === site.id ||
              (site.templateId && bfs.templateId === site.templateId)
          ) ||
          bfSiteBrigadeSets.some((bsb) => brigadesMatch(bsb, siteBrigades))
        ) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Determines whether the current battle is a `rescue_attempt` or `battle_challenge` (REG p. 94).
   *
   * @param {object} state RoomState schema.
   * @param {string} activePlayerId Attacking player session ID.
   * @param {string} defenderPlayerId Defending player session ID.
   * @param {Array<object>} [heroesInBattle=[]] Attacking Heroes on the battlefield.
   * @param {Array<object>} [battlefieldList=[]] Cards currently on the battlefield.
   * @returns {string} `BATTLE_TYPES.RESCUE_ATTEMPT` or `BATTLE_TYPES.BATTLE_CHALLENGE`.
   */
  static determineBattleType(
    state,
    activePlayerId,
    defenderPlayerId,
    heroesInBattle = [],
    battlefieldList = []
  ) {
    if (!state) return BATTLE_TYPES.RESCUE_ATTEMPT;
    if (
      state.battle?.rescueAlreadySucceeded ||
      BattleEntryTracker.isBattleChallengeDeclined(state)
    ) {
      return BATTLE_TYPES.BATTLE_CHALLENGE;
    }
    const accessible = this.hasLostSoulAccess(
      state,
      activePlayerId,
      defenderPlayerId,
      heroesInBattle,
      battlefieldList
    );
    return accessible ? BATTLE_TYPES.RESCUE_ATTEMPT : BATTLE_TYPES.BATTLE_CHALLENGE;
  }

  /**
   * Recalculates battle numbers and updates state.battle schema.
   *
   * @param {any} roomOrState GameRoom instance or RoomState schema.
   * @returns {object|null} Evaluation result or null.
   */
  static recalculate(roomOrState) {
    const state = roomOrState?.state || roomOrState;
    if (!state || !state.battle) return null;

    const activePlayerId = state.activePlayer || "";
    const defenderPlayerId = this.getDefenderSessionId(state);

    const initialList = state.battlefield ? Array.from(state.battlefield) : [];
    const initialRescuer = BattleCalculator.calculateSide(initialList, activePlayerId);
    if (initialRescuer.characters.length > 0 && state.battle) {
      state.battle.rescueAttemptOccurred = true;
    }
    const initialBlocker = BattleCalculator.calculateSide(initialList, defenderPlayerId);
    if (initialBlocker.characters.length > 0 && state.battle) {
      state.battle.blockOccurred = true;
    }

    // State-based rule: discard any enhancement in battle lacking a matching character brigade
    this.discardOrphanedEnhancements(roomOrState);

    const battlefieldList = state.battlefield ? Array.from(state.battlefield) : [];

    const canDefenderRepresent = BattleEntryTracker.canDefenderRepresentAfterNegatedChooseOpponent(
      state,
      defenderPlayerId
    );
    const result = BattleCalculator.evaluateBattle({
      battlefield: battlefieldList,
      activePlayerId,
      defenderPlayerId,
      lastBattleCardPlayerId: state.lastBattleCardPlayerId || "",
      currentPhase: state.currentPhase || PHASES.BATTLE,
      blockOccurred: Boolean(state.battle?.blockOccurred) && !canDefenderRepresent,
    });

    state.battle.rescuerStrength = result.rescuer.strength;
    state.battle.rescuerToughness = result.rescuer.toughness;
    state.battle.blockerStrength = result.blocker.strength;
    state.battle.blockerToughness = result.blocker.toughness;
    const computedBattleType =
      result.rescuer.characters.length > 0 || result.blocker.characters.length > 0
        ? this.determineBattleType(
            state,
            activePlayerId,
            defenderPlayerId,
            result.rescuer.characters,
            battlefieldList
          )
        : BATTLE_TYPES.RESCUE_ATTEMPT;
    state.battle.battleType = computedBattleType;
    BattleEntryTracker.setBattleType(state, computedBattleType);
    if (result.initiativePlayerId && state.battle.initiativeOverridePlayerId) {
      state.battle.initiativePlayerId = state.battle.initiativeOverridePlayerId;
    } else {
      state.battle.initiativeOverridePlayerId = "";
      state.battle.initiativePlayerId = result.initiativePlayerId;
    }
    state.battle.stateReason = result.stateReason;
    if (
      result.stateReason !== BATTLE_STATE_REASON.STALEMATE &&
      result.stateReason !== BATTLE_STATE_REASON.MUTUAL_DESTRUCTION
    ) {
      state.battle.consecutivePasses = 0;
    }
    state.battle.lastCardPlayedPlayerId = state.lastBattleCardPlayerId || "";

    // Clean up aborted rescue attempt if all attackers (and blockers) have left the battlefield,
    // unless an EffectChronicle is actively resolving (e.g. before a subsequent add-to-battle step).
    const hasActiveChronicle = Boolean(
      state.effectChronicle?.isResolving || (state.effectChronicle?.items?.length || 0) > 0
    );
    if (
      state.currentPhase === PHASES.BATTLE &&
      state.battle.rescueAttemptOccurred &&
      result.rescuer.characters.length === 0 &&
      result.blocker.characters.length === 0 &&
      !state.battle.rescueAlreadySucceeded &&
      !roomOrState?._pendingBattleResolution &&
      !hasActiveChronicle
    ) {
      state.battle.rescueAttemptOccurred = false;
      state.battle.blockOccurred = false;
      state.battle.blockDeclined = false;
      state.battle.initiativeOverridePlayerId = "";
      state.battle.specialInitiativePlayerId = "";
      state.battle.consecutivePasses = 0;
      state.lastBattleCardPlayerId = "";
      state.battle.lastCardPlayedPlayerId = "";
      state.battle.rescuerStrength = 0;
      state.battle.rescuerToughness = 0;
      state.battle.blockerStrength = 0;
      state.battle.blockerToughness = 0;
      state.battle.initiativePlayerId = "";
      state.battle.stateReason = BATTLE_STATE_REASON.NO_BATTLE;
      state.battle.battleType = BATTLE_TYPES.RESCUE_ATTEMPT;
      BattleEntryTracker.setBattleType(state, BATTLE_TYPES.RESCUE_ATTEMPT);
      logger.debug("[BattleService] Aborted rescue attempt cleaned up (0 attackers and 0 blockers remaining).");
      return {
        ...result,
        stateReason: BATTLE_STATE_REASON.NO_BATTLE,
        initiativePlayerId: "",
      };
    }

    logger.debug(
      `[BattleService] Recalculated: Rescuer ${result.rescuer.strength}/${result.rescuer.toughness}, ` +
      `Blocker ${result.blocker.strength}/${result.blocker.toughness}, Reason: ${result.stateReason}, ` +
      `Initiative: ${result.initiativePlayerId || "none"}`
    );

    return result;
  }

  /**
   * Resets battle state, cleans up temporary battle flags, discards non-weapon
   * battle enhancements, and returns surviving characters to their owner's territory.
   *
   * @param {any} roomOrState GameRoom instance or RoomState schema.
   */
  static reset(roomOrState) {
    const room = roomOrState?.state ? roomOrState : null;
    const state = roomOrState?.state || roomOrState;
    if (!state || !state.battle) return;

    state.lastBattleCardPlayerId = "";
    state.battle.rescuerStrength = 0;
    state.battle.rescuerToughness = 0;
    state.battle.blockerStrength = 0;
    state.battle.blockerToughness = 0;
    state.battle.initiativePlayerId = "";
    state.battle.specialInitiativePlayerId = "";
    state.battle.initiativeOverridePlayerId = "";
    state.battle.rescueAttemptOccurred = false;
    state.battle.blockOccurred = false;
    state.battle.blockDeclined = false;
    state.battle.rescueAlreadySucceeded = false;
    state.battle.consecutivePasses = 0;
    state.battle.stateReason = BATTLE_STATE_REASON.NO_BATTLE;
    state.battle.battleType = BATTLE_TYPES.RESCUE_ATTEMPT;
    state.battle.lastCardPlayedPlayerId = "";
    if (room) {
      room._pendingSpecialInitiativeItem = null;
      room._activeSpecialInitiativeContext = null;
      const { TriggeredEffectService } = require("./TriggeredEffectService");
      TriggeredEffectService.clearBattleSingleTriggers(room);
    }
    BattleEntryTracker.resetBattle(state);
    AbilityActivationTracker.resetBattle(state);
    const { BattleActivationOrderService } = require("./BattleActivationOrderService");
    BattleActivationOrderService.resetBattle(roomOrState);
    const { AbilityExecutionLedger } = require("./AbilityExecutionLedger");
    const { InterruptFrameService } = require("./InterruptFrameService");
    const { NegateSuppressionService } = require("./NegateSuppressionService");
    const { RestrictService } = require("./RestrictService");
    const { PreventService } = require("./PreventService");
    const { GainHandler } = require("../ast/handlers/GainHandler");
    const { FirstStrikeHandler } = require("../ast/handlers/FirstStrikeHandler");
    const { ParalyzeHandler } = require("../ast/handlers/ParalyzeHandler");
    const { ProtectionStatusService } = require("./ProtectionStatusService");
    AbilityExecutionLedger.advanceBattle(roomOrState);
    InterruptFrameService.clearFrames(roomOrState);
    NegateSuppressionService.onBattleEnd(roomOrState);
    RestrictService.onBattleEnd(roomOrState);
    PreventService.onBattleEnd(roomOrState);
    const { BattleNextCardInterceptorService } = require("./BattleNextCardInterceptorService");
    BattleNextCardInterceptorService.clearAll(roomOrState);
    GainHandler.expireGrantedModifiers(roomOrState, ["until_end_of_battle"]);
    FirstStrikeHandler.expireFirstStrike(roomOrState, ["until_end_of_battle"]);
    ParalyzeHandler.expireParalyzeEffects(roomOrState, ["until_end_of_battle"]);
    ProtectionStatusService.onBattleEnd(roomOrState);

    const isArena = Boolean(state.isArenaMode ?? state.isSandboxMode);

    // Clean up banded cards, temporary control, phase immunities, and resolve remaining battlefield cards
    if (state.battlefield && state.battlefield.length > 0) {
      const snapshot = Array.from(state.battlefield);
      const survivingCharIds = new Set(
        snapshot
          .filter((c) => CombatClassifier.isHero(c) || CombatClassifier.isEvilCharacter(c))
          .map((c) => c.id)
      );

      for (const card of snapshot) {
        if (card.isBanded) {
          card.isBanded = false;
          card.bandedTo = "";
          if (card.originalOwnerId && card.controllerId !== card.originalOwnerId) {
            logger.info(
              `[BattleService] Reverting temporary control of banded card '${card.Name}' (${card.id}) to original owner '${card.originalOwnerId}'.`
            );
            card.controllerId = card.originalOwnerId;
          }
        }
        if (card.isImmune || card.isProtected) {
          const protDur = String(card._protection?.duration || "").toLowerCase().trim();
          const persistsAfterBattle =
            protDur === "permanent" ||
            protDur === "this_turn" ||
            protDur === "one_round" ||
            protDur === "until_end_of_phase" ||
            protDur === "while_condition";
          if (!card._protection || !persistsAfterBattle) {
            card.isImmune = false;
            card.isProtected = false;
            card.protectionReason = "";
            card._protection = null;
          }
        }
      }
      ProtectionStatusService.sync(roomOrState);

      if (!isArena) {
        const { moveCard } = require("./cardService");
        for (const card of snapshot) {
          const ownerId = card.originalOwnerId || card.ownerId || card.controllerId;
          const owner = state.players?.get ? state.players.get(ownerId) : state.players?.[ownerId];
          if (!owner) continue;

          const isEnh = CombatClassifier.isGoodEnhancement(card) || CombatClassifier.isEvilEnhancement(card);
          const isChar = CombatClassifier.isHero(card) || CombatClassifier.isEvilCharacter(card);
          const isCarriedWeapon =
            isEnh &&
            this.isWeaponEnhancement(card) &&
            card.attachedTo &&
            survivingCharIds.has(card.attachedTo);
          const isSite = matchesTargetType(card, "site", card.inGameType || card.Type || "");

          const targetZone = isChar || isCarriedWeapon || isSite ? ZONES.TERRITORY : ZONES.DISCARD;
          const preservedAttachTo = isCarriedWeapon ? card.attachedTo : null;

          if (room?.cardLookup) {
            moveCard(
              owner,
              state,
              room.cardLookup,
              ZONES.BATTLEFIELD,
              targetZone,
              card.id,
              1,
              {},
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
              removed.attachedTo = preservedAttachTo;
              if (owner[targetZone]) {
                owner[targetZone].push(removed);
              }
            }
          }
        }
      }
      ProtectionStatusService.sync(roomOrState);
    }

    logger.debug("[BattleService] Battle state reset to default NO_BATTLE.");
  }
}

module.exports = { BattleService };


/**
 * @module shared/rules/StateFilterEvaluator
 * Pure evaluator for AST TargetSelector `state_filters` (REG v11.1.0).
 */
const { ZONES } = require("../zones");
const { isCharacterSideType, matchesTargetType } = require("../cardHierarchy");
const { SideAttributeEvaluator } = require("./SideAttributeEvaluator");
const { BattleEntryTracker } = require("./BattleEntryTracker");

const TURN_RUNTIME_FLAG_KEYS = {
  played_this_turn: "playedThisTurn",
  played_this_battle: "playedThisBattle",
  drawn_this_turn: "drawnThisTurn",
  entered_battle_this_turn: "enteredBattleThisTurn",
  first_played_this_battle: "firstPlayedThisBattle",
  first_played_this_turn: "firstPlayedThisTurn",
  next_played: "nextPlayed",
  last_played: "lastPlayed",
};

/**
 * Pure service evaluating structured `state_filters` on TargetSelector nodes.
 */
class StateFilterEvaluator {
  /**
   * Evaluates all `state_filters` against a card (logical AND).
   *
   * @param {object} card Candidate card instance.
   * @param {string[]} [stateFilters=[]] Array of canonical state_filter tokens.
   * @param {object} [context={}] Runtime evaluation context (`room`, `sourceCard`, `actingPlayer`).
   * @returns {boolean} True if all state predicates hold (or list is empty).
   */
  static matchesStateFilters(card, stateFilters = [], context = {}) {
    if (!card) return false;
    if (!Array.isArray(stateFilters) || stateFilters.length === 0) return true;

    for (let i = 0; i < stateFilters.length; i++) {
      if (!this.matchesSingleState(card, stateFilters[i], context)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Evaluates a single canonical state_filter token against a card.
   *
   * @param {object} card Candidate card instance.
   * @param {string} stateToken Canonical state_filter identifier.
   * @param {object} [context={}] Runtime evaluation context.
   * @returns {boolean} True if the state predicate is satisfied.
   */
  static matchesSingleState(card, stateToken, context = {}) {
    if (!card || !stateToken) return true;
    const token = String(stateToken).trim().toLowerCase();
    const room = context.room;
    const rawBattlefield = room?.state?.battlefield;
    const battlefield = rawBattlefield && typeof rawBattlefield.filter === "function" ? Array.from(rawBattlefield) : null;
    const isInBattle = card.zone === ZONES.BATTLEFIELD || Boolean(battlefield?.some((c) => c.id === card.id));
    const controllerId = card.controllerId || card.ownerId || "";
    const activePlayer = room?.state?.activePlayer || "";

    switch (token) {
      case "in_battle":
        return isInBattle;
      case "not_in_battle":
        return !isInBattle;
      case "attacking":
      case "rescuing":
        if (!isInBattle) return false;
        return activePlayer ? Boolean(controllerId && controllerId === activePlayer) : this._isGoodCharacterLike(card);
      case "blocking":
        if (!isInBattle) return false;
        return activePlayer ? Boolean(controllerId && controllerId !== activePlayer) : this._isEvilCharacterLike(card);
      case "banded":
        return Boolean(card.isBanded || card.bandedTo);
      case "first_played_this_turn":
        return this._isFirstPlayedThisTurn(card, context);
      case "lone":
        return this._isLoneInBattle(card, controllerId, battlefield, isInBattle, context);
      case "opposed":
      case "blocked":
        if (!isInBattle) return false;
        if (battlefield && controllerId) {
          return battlefield.some((c) => (c.controllerId || c.ownerId) !== controllerId && this._isCharacterLike(c));
        }
        return Boolean(card.isBlocked ?? card.isOpposed ?? room?.state?.battle?.blockOccurred);
      case "unblocked":
        if (!isInBattle) return false;
        if (battlefield && controllerId) {
          return !battlefield.some((c) => (c.controllerId || c.ownerId) !== controllerId && this._isCharacterLike(c));
        }
        if (typeof card.isUnblocked === "boolean") return card.isUnblocked;
        return room?.state?.battle?.blockOccurred === false;
      case "captured":
        return card.zone === ZONES.LAND_OF_BONDAGE || Boolean(card.isCaptured);
      case "set_aside": {
        const rawCounter =
          typeof card.counters?.get === "function"
            ? card.counters.get("setaside")
            : card.counters?.setaside;
        return card.zone === ZONES.SET_ASIDE || Boolean(card.isSetAside) || Number(rawCounter || 0) > 0;
      }
      case "face_down":
        return Boolean(card.isFaceDown);
      case "face_up":
        return !card.isFaceDown;
      case "attached_to_self":
      case "held_by_self":
        return Boolean(context.sourceCard?.id && card.attachedTo && card.attachedTo === context.sourceCard.id);
      case "equipped":
        return Boolean(card.isEquipped) || this._getAttachedCards(card, room).length > 0;
      case "holding_weapon":
        return Boolean(card.holdingWeapon) || this._getAttachedCards(card, room).some((c) =>
          SideAttributeEvaluator.matchesClasses(c, ["Weapon"])
        );
      case "occupied":
        return this._isOccupied(card, room);
      case "unoccupied":
        return !this._isOccupied(card, room);
      case "in_same_zone":
        return Boolean(context.sourceCard?.zone && card.zone && card.zone === context.sourceCard.zone);
      case "single_brigade": {
        const brigades = this._extractBrigades(card);
        return brigades.length === 1 && !brigades.includes("multi");
      }
      case "multi_brigade": {
        const brigades = this._extractBrigades(card);
        return brigades.length > 1 || brigades.includes("multi");
      }
      case "protected":
        return Boolean(card.isProtected || card._protection);
      case "immune":
        return Boolean(card.isImmune);
      case "activated":
        return typeof card.isActivated === "boolean"
          ? card.isActivated
          : (card.zone === ZONES.TERRITORY || card.zone === ZONES.BATTLEFIELD);
      case "inactive":
        return typeof card.isActivated === "boolean"
          ? !card.isActivated
          : card.zone === ZONES.ARTIFACT;
      case "converted":
        return Boolean(card.isConverted);
      case "poisoned": {
        const rawPoison = typeof card.counters?.get === "function" ? card.counters.get("poison") : card.counters?.poison;
        return Boolean(card.isPoisoned || Number(rawPoison || 0) > 0);
      }
      case "diseased": {
        const rawDisease = typeof card.counters?.get === "function" ? card.counters.get("disease") : card.counters?.disease;
        return Boolean(card.isDiseased || Number(rawDisease || 0) > 0);
      }
      case "paralyzed": {
        const rawParalyze = typeof card.counters?.get === "function" ? card.counters.get("paralyze") : card.counters?.paralyze;
        return Boolean(card.isParalyzed || Number(rawParalyze || 0) > 0);
      }
      case "revealed":
        return Boolean(card.isRevealed || card.zone === "revealed") ||
          Boolean(room?.state?.revealedCards?.some?.((c) => c.id === card.id)) ||
          Boolean(context.previousSnapshot?.revealedCardIds?.includes?.(card.id)) ||
          Boolean(
            context.stepSnapshots &&
            Object.values(context.stepSnapshots).some((s) => s?.revealedCardIds?.includes?.(card.id))
          );
      case "about_to_be_discarded":
        return Boolean(card.aboutToBeDiscarded || (context.aboutToBeDiscardedCardId && context.aboutToBeDiscardedCardId === card.id));
      case "lowest_toughness":
        return this._matchesLowestToughness(card, context);
      case "not_owned_by_controller": {
        const origOwner = card.originalOwnerId || card.ownerId || "";
        const currentCtrl = card.controllerId || context.candidateOwnerId || context.actingPlayer?.sessionId || "";
        if (!origOwner || !currentCtrl) return Boolean(card.notOwnedByController);
        return origOwner !== currentCtrl;
      }
      case "successful_in_battle": {
        if (typeof card.successfulInBattle === "boolean") return card.successfulInBattle;
        if (typeof card.wasSuccessfulInBattle === "boolean") return card.wasSuccessfulInBattle;
        if (context.successfulInBattleCardIds?.includes?.(card.id)) return true;
        const battle = room?.state?.battle;
        if (isInBattle && battle) {
          const isAttacker = activePlayer ? controllerId === activePlayer : this._isGoodCharacterLike(card);
          if (isAttacker && battle.rescueAlreadySucceeded) return true;
          if (!isAttacker && battle.blockOccurred && !battle.rescueAlreadySucceeded && battle.stateReason === "blocker_winning") {
            return true;
          }
        }
        return false;
      }
      case "side_battle_loser":
        return Boolean(
          card.sideBattleLoser ||
          card.isSideBattleLoser ||
          context.sideBattleLoserCardIds?.includes?.(card.id) ||
          context.previousSnapshot?.sideBattleLoserIds?.includes?.(card.id)
        );
      case "treated_as_evil_character": {
        if (typeof card.treatedAsEvilCharacter === "boolean") return card.treatedAsEvilCharacter;
        if (context.treatedAsEvilCharacterCardIds?.includes?.(card.id)) return true;
        const inGame = String(card.inGameType || "").toLowerCase();
        const printed = Array.isArray(card.Type) ? card.Type.join("/").toLowerCase() : String(card.Type || "").toLowerCase();
        return Boolean(
          inGame &&
          (inGame.includes("evil character") || inGame === "ec") &&
          printed &&
          !printed.includes("evil character")
        );
      }
      case "treated_as_lost_soul": {
        if (typeof card.treatedAsLostSoul === "boolean") return card.treatedAsLostSoul;
        if (context.treatedAsLostSoulCardIds?.includes?.(card.id)) return true;
        const isCaptured = card.zone === ZONES.LAND_OF_BONDAGE || Boolean(card.isCaptured);
        const printed = Array.isArray(card.Type) ? card.Type.join("/").toLowerCase() : String(card.Type || "").toLowerCase();
        const isPrintedLS = Boolean(card.isLostSoul) || printed.includes("lost soul");
        return Boolean(isCaptured && !isPrintedLS && SideAttributeEvaluator.resolveIsHuman(card) !== false);
      }
      default: {
        const camelKey = TURN_RUNTIME_FLAG_KEYS[token];
        if (token === "last_played" && Array.isArray(room?._phasePlayedCards)) {
          if (card[camelKey] || card[token] || context.lastPlayedCardId === card.id) {
            return true;
          }
          const entries = room._phasePlayedCards;
          const srcId = context.sourceCard?.id;
          const srcIdx = srcId ? entries.findIndex((e) => e.cardId === srcId) : -1;
          const cutoff = srcIdx !== -1 ? srcIdx : entries.length;
          for (let idx = cutoff - 1; idx >= 0; idx--) {
            if (entries[idx]?.cardId && entries[idx].cardId !== srcId) {
              return entries[idx].cardId === card.id;
            }
          }
          return false;
        }
        if (token === "next_played" && Array.isArray(room?._phasePlayedCards)) {
          if (card[camelKey] || card[token] || context.nextPlayedCardId === card.id) {
            return true;
          }
          const entries = room._phasePlayedCards;
          const srcId = context.sourceCard?.id;
          const srcIdx = srcId ? entries.findIndex((e) => e.cardId === srcId) : -1;
          if (srcIdx !== -1) {
            for (let idx = srcIdx + 1; idx < entries.length; idx++) {
              if (entries[idx]?.cardId && entries[idx].cardId !== srcId) {
                return entries[idx].cardId === card.id;
              }
            }
          }
          return false;
        }
        if (token === "entered_battle_this_turn") {
          return (
            BattleEntryTracker.hasEnteredBattleThisTurn(room?.state || context.state, card.id, card) ||
            Boolean(card[camelKey] ?? card[token] ?? context[camelKey]?.includes?.(card.id))
          );
        }
        if (camelKey) {
          return Boolean(card[camelKey] ?? card[token] ?? context[camelKey]?.includes?.(card.id));
        }
        return Boolean(card[token]);
      }
    }
  }

  /** @private */
  static _matchesLowestToughness(card, context = {}) {
    if (context.deferPoolStateFilters === true) {
      return true;
    }
    const { StatFilterEvaluator } = require("./StatFilterEvaluator");
    const myToughness = StatFilterEvaluator.getCardStats(card).toughness;
    if (typeof context.lowestToughness === "number") {
      return myToughness === context.lowestToughness;
    }
    if (Array.isArray(context.candidateCards) && context.candidateCards.length > 0) {
      let minT = Infinity;
      for (const c of context.candidateCards) {
        if (!c) continue;
        const t = StatFilterEvaluator.getCardStats(c).toughness;
        if (t < minT) minT = t;
      }
      return myToughness === minT;
    }
    if (typeof card.isLowestToughness === "boolean") {
      return card.isLowestToughness;
    }
    return true;
  }

  /** @private */
  static _isFirstPlayedThisTurn(card, context = {}) {
    if (typeof card.firstPlayedThisTurn === "boolean") return card.firstPlayedThisTurn;
    if (typeof card.first_played_this_turn === "boolean") return card.first_played_this_turn;
    if (Array.isArray(context.firstPlayedThisTurn)) {
      return context.firstPlayedThisTurn.includes(card.id);
    }

    const state = context.room?.state || context.state;
    const entries = state?._turnPlayedCards;
    if (!Array.isArray(entries) || entries.length === 0) {
      return false;
    }

    const controllerId = card.controllerId || card.ownerId || context.candidateOwnerId || "";
    const parentType = String(context.parentTargetDef?.target_type || "").toLowerCase().trim();
    const filterByType = Boolean(parentType && !["card", "any", "all"].includes(parentType));

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry?.cardId) continue;
      if (controllerId && entry.playerId && entry.playerId !== controllerId) continue;
      if (filterByType) {
        const entryCard = context.room?.cardLookup?.get?.(entry.cardId);
        const typeStr = entry.cardType || entryCard?.inGameType || entryCard?.Type || "";
        if (!matchesTargetType(entryCard || { Type: typeStr }, parentType, typeStr)) continue;
      }
      return entry.cardId === card.id;
    }
    return false;
  }

  /** @private */
  static _isLoneInBattle(card, controllerId, battlefield, isInBattle, context) {
    if (!battlefield) {
      return Boolean(card.isLone ?? context.isLone);
    }
    if (!isInBattle) {
      const scopes = Array.isArray(context.targetDef?.scope)
        ? context.targetDef.scope.map((s) => String(s || "").toLowerCase())
        : [];
      const zone = context.candidateZone || card.zone;
      if (zone && scopes.includes(zone) && !scopes.includes("battle") && !scopes.includes("battlefield")) {
        const player = context.room?.state?.players?.get?.(controllerId);
        const zoneList = player?.[zone] ? Array.from(player[zone]) : [];
        const charsInZone = zoneList.filter((c) => this._isCharacterLike(c));
        return charsInZone.length === 1 && charsInZone.some((c) => c.id === card.id);
      }
      return false;
    }
    const controlledChars = battlefield.filter(
      (c) => (c.controllerId || c.ownerId) === controllerId && this._isCharacterLike(c)
    );
    return controlledChars.length === 1 && controlledChars.some((c) => c.id === card.id);
  }

  /** @private */
  static _isOccupied(card, room) {
    if (card.isOccupied) return true;
    if (Array.isArray(card.ORDIR) && card.ORDIR.some((o) => String(o || "").trim().toLowerCase() === "occupied")) {
      return true;
    }
    return this._getAttachedCards(card, room).length > 0;
  }

  /** @private */
  static _getAttachedCards(card, room) {
    if (!card?.id || !room?.state) return [];
    const attached = [];
    const pushMatch = (list) => {
      if (!list) return;
      for (const c of list) {
        if (c && c.attachedTo === card.id) attached.push(c);
      }
    };
    pushMatch(room.state.battlefield);
    if (room.state.players && typeof room.state.players.values === "function") {
      for (const p of room.state.players.values()) {
        pushMatch(p.territory);
        pushMatch(p.land_of_bondage);
        pushMatch(p.set_aside);
      }
    }
    return attached;
  }

  /** @private */
  static _extractBrigades(card) {
    let raw = Array.isArray(card.Brigades) && card.Brigades.length > 0
      ? card.Brigades
      : card.Brigade;
    if ((!raw || (Array.isArray(raw) && raw.length === 0)) && card.templateId) {
      const dbCard = SideAttributeEvaluator.lookupDbCard(card);
      if (dbCard) {
        raw = Array.isArray(dbCard.Brigades) && dbCard.Brigades.length > 0 ? dbCard.Brigades : dbCard.Brigade;
      }
    }
    const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split("/") : []);
    return Array.from(
      new Set(
        list
          .flatMap((b) => String(b || "").split("/"))
          .map((b) => b.trim().toLowerCase())
          .filter((b) => b && b !== "none" && b !== "neutral" && b !== "colorless")
      )
    );
  }

  /** @private */
  static _isCharacterLike(card) {
    if (!card) return false;
    if (card.IsEnhancement) return false;
    const t = card.inGameType || card.Type || "";
    if (t) return isCharacterSideType(t);
    return Boolean(card.IsCharacter);
  }

  /** @private */
  static _isGoodCharacterLike(card) {
    const t = String(card.inGameType || card.Type || "").toLowerCase();
    const a = String(card.inGameAlignment || card.Alignment || "").toLowerCase();
    return t.includes("hero") || (a.includes("good") && this._isCharacterLike(card));
  }

  /** @private */
  static _isEvilCharacterLike(card) {
    const t = String(card.inGameType || card.Type || "").toLowerCase();
    const a = String(card.inGameAlignment || card.Alignment || "").toLowerCase();
    return t.includes("evil character") || t === "ec" || (a.includes("evil") && this._isCharacterLike(card));
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { StateFilterEvaluator };
}

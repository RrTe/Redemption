/**
 * @module shared/rules/BattleEntryTracker
 * Pure, deterministic tracker for character battle entries per turn (unique vs. generic),
 * attack/defend roles, battle type (rescue attempt vs. battle challenge), and the
 * pre-block `choose opponent` negation re-presentation window (REG S. 102, S. 105).
 */

const { ZONES } = require("../zones");
const { BATTLE_TYPES, BATTLE_CHARACTER_ROLES } = require("../battleConstants");
const { SideAttributeEvaluator } = require("./SideAttributeEvaluator");
const { CombatClassifier } = require("./CombatClassifier");

/**
 * Tracks battle entries and pre-block choose-opponent state on RoomState.
 */
class BattleEntryTracker {
  /**
   * Resolves the underlying RoomState (or plain mock state) from a room or state object.
   *
   * @param {object} roomOrState GameRoom instance or RoomState object.
   * @returns {object|null} State object or null.
   */
  static _getState(roomOrState) {
    if (!roomOrState) return null;
    return roomOrState.state || roomOrState;
  }

  /**
   * Ensures the non-schema battle-entry tracker store exists on the state object.
   *
   * @param {object} roomOrState GameRoom instance or RoomState object.
   * @returns {object|null} Tracker store.
   */
  static _ensureStore(roomOrState) {
    const state = this._getState(roomOrState);
    if (!state) return null;
    if (!state._battleEntryTracker) {
      state._battleEntryTracker = {
        seq: 0,
        turnEpoch: 0,
        entries: [],
        battleType: BATTLE_TYPES.RESCUE_ATTEMPT,
        battleChallengeDeclined: false,
        preBlockChooseOpponent: null,
      };
    }
    return state._battleEntryTracker;
  }

  /**
   * Determines whether a character is generic (may enter the Field of Battle multiple times per turn).
   *
   * @param {object} card Character card instance.
   * @param {object} [options={}] Optional side resolution options.
   * @returns {boolean} True when the character is generic.
   */
  static isGenericCharacter(card, options = {}) {
    if (!card) return false;
    return SideAttributeEvaluator.resolveIsGeneric(card, options) === true;
  }

  /**
   * Returns true if `cardId` has already entered the Field of Battle this turn.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} cardId Card instance ID.
   * @param {object|null} [card=null] Optional card fallback for stateless unit checks.
   * @returns {boolean} True if the character entered battle this turn.
   */
  static hasEnteredBattleThisTurn(roomOrState, cardId, card = null) {
    const state = this._getState(roomOrState);
    const store = state?._battleEntryTracker;
    if (store && cardId) {
      const matched = store.entries.some(
        (e) => !e.undone && e.cardId === cardId && e.turnEpoch === store.turnEpoch
      );
      if (matched) return true;
    }
    return Boolean(card?.enteredBattleThisTurn);
  }

  /**
   * Validates the REG S. 105 once-per-turn battle entry rule for unique characters.
   * Moving between battles within the Field of Battle does not count as an additional entry.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} card Character card attempting to enter battle.
   * @param {object} [options={}] Optional `{ fromZone, isMovingBetweenBattles }`.
   * @returns {{ valid: boolean, error?: string }}
   */
  static canUniqueCharacterEnterBattle(roomOrState, card, options = {}) {
    if (!card) return { valid: true };
    if (options.fromZone === ZONES.BATTLEFIELD || options.isMovingBetweenBattles) {
      return { valid: true };
    }
    if (this.isGenericCharacter(card, options)) {
      return { valid: true };
    }
    if (this.hasEnteredBattleThisTurn(roomOrState, card.id, card)) {
      return {
        valid: false,
        error: "A unique character can only enter the Field of Battle once per turn!",
      };
    }
    return { valid: true };
  }

  /**
   * Resolves whether an entering character is attacking or defending per 5th Ed. Glossary (S. 18-20).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} playerId Controller session ID entering battle.
   * @returns {"attacking"|"defending"} Resolved battle role.
   */
  static resolveEntryRole(roomOrState, playerId) {
    const state = this._getState(roomOrState);
    if (!state) return BATTLE_CHARACTER_ROLES.ATTACKING;
    if (state.activePlayer && playerId === state.activePlayer) {
      return BATTLE_CHARACTER_ROLES.ATTACKING;
    }
    const bf = Array.isArray(state.battlefield) ? state.battlefield : Array.from(state.battlefield || []);
    const hasOpposingChar = bf.some(
      (c) =>
        (c.controllerId || c.originalOwnerId) !== playerId &&
        (CombatClassifier.isHero(c) || CombatClassifier.isEvilCharacter(c))
    );
    if (!hasOpposingChar && !state.battle?.blockOccurred && !state.battle?.rescueAttemptOccurred) {
      return BATTLE_CHARACTER_ROLES.ATTACKING;
    }
    return BATTLE_CHARACTER_ROLES.DEFENDING;
  }

  /**
   * Records a character entering the Field of Battle from another location.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} params Entry parameters.
   * @param {object} params.card Character card instance.
   * @param {string} params.playerId Controlling player session ID.
   * @param {string} params.fromZone Source zone.
   * @param {string} params.toZone Destination zone.
   * @param {string} [params.role] Explicit role override.
   * @param {string|null} [params.viaEffect=null] AST battle entry effect verb if effect-driven.
   * @param {boolean} [params.isMovingBetweenBattles=false] True if moving between battles within Field of Battle.
   * @returns {{ entryId: number, isGeneric: boolean, role: string } | null}
   */
  static recordBattleEntry(
    roomOrState,
    { card, playerId, fromZone, toZone, role, viaEffect = null, isMovingBetweenBattles = false } = {}
  ) {
    if (!card?.id || toZone !== ZONES.BATTLEFIELD || fromZone === ZONES.BATTLEFIELD || isMovingBetweenBattles) {
      return null;
    }
    const store = this._ensureStore(roomOrState);
    if (!store) return null;

    const resolvedRole = role || this.resolveEntryRole(roomOrState, playerId);
    const isGeneric = this.isGenericCharacter(card);
    const entryId = ++store.seq;

    store.entries.push({
      entryId,
      cardId: card.id,
      playerId: playerId || card.controllerId || "",
      role: resolvedRole,
      isGeneric,
      viaEffect: viaEffect || null,
      turnEpoch: store.turnEpoch,
      undone: false,
    });

    card.enteredBattleThisTurn = true;
    card._battleRole = resolvedRole;

    if (
      store.preBlockChooseOpponent?.representWindowOpen &&
      playerId &&
      playerId === store.preBlockChooseOpponent.defenderId
    ) {
      store.preBlockChooseOpponent.representWindowOpen = false;
      store.preBlockChooseOpponent.representConsumed = true;
    }

    return { entryId, isGeneric, role: resolvedRole };
  }

  /**
   * Reverts a recorded battle entry on Undo, clearing `enteredBattleThisTurn` if no earlier
   * active entry for the same card remains in this turn.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {number} entryId Recorded entry ID.
   * @param {Map<string, object>|null} [cardLookup=null] Optional card lookup map.
   */
  static undoBattleEntry(roomOrState, entryId, cardLookup = null) {
    const store = this._ensureStore(roomOrState);
    if (!store || !entryId) return;
    const entry = store.entries.find((e) => e.entryId === entryId);
    if (!entry) return;
    entry.undone = true;

    const stillEntered = store.entries.some(
      (e) => !e.undone && e.cardId === entry.cardId && e.turnEpoch === store.turnEpoch
    );
    if (!stillEntered && cardLookup?.get) {
      const card = cardLookup.get(entry.cardId);
      if (card) {
        card.enteredBattleThisTurn = false;
        card._battleRole = "";
      }
    }
  }

  /**
   * Records a pre-block `choose opponent` effect so a later Negate implementation can query
   * and open the REG S. 102 defender re-presentation window.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} params Metadata `{ effectItemId, chosenCardId, defenderId }`.
   */
  static recordPreBlockChooseOpponent(roomOrState, { effectItemId = "", chosenCardId = "", defenderId = "" } = {}) {
    const store = this._ensureStore(roomOrState);
    if (!store) return;
    store.preBlockChooseOpponent = {
      effectItemId,
      chosenCardId,
      defenderId,
      negated: false,
      representWindowOpen: false,
      representConsumed: false,
    };
  }

  /**
   * Future-Negate integration hook (REG S. 102): marks a pre-block `choose opponent` effect
   * as negated and opens the defender's re-presentation window iff the defender controls no
   * character on their side of battle.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} [filter={}] Optional `{ effectItemId, chosenCardId }` filter.
   * @returns {{ handled: boolean, canDefenderRepresent: boolean, defenderId?: string }}
   */
  static markPreBlockChooseOpponentNegated(roomOrState, { effectItemId = "", chosenCardId = "" } = {}) {
    const state = this._getState(roomOrState);
    const store = this._ensureStore(state);
    const pre = store?.preBlockChooseOpponent;
    if (!pre) {
      return { handled: false, canDefenderRepresent: false };
    }
    if (effectItemId && pre.effectItemId && pre.effectItemId !== effectItemId) {
      return { handled: false, canDefenderRepresent: false };
    }
    if (chosenCardId && pre.chosenCardId && pre.chosenCardId !== chosenCardId) {
      return { handled: false, canDefenderRepresent: false };
    }

    pre.negated = true;
    const bf = Array.isArray(state?.battlefield) ? state.battlefield : Array.from(state?.battlefield || []);
    const defenderChars = bf.filter(
      (c) =>
        (c.controllerId || c.originalOwnerId) === pre.defenderId &&
        (CombatClassifier.isHero(c) || CombatClassifier.isEvilCharacter(c))
    );
    pre.representWindowOpen = defenderChars.length === 0;
    return {
      handled: true,
      canDefenderRepresent: pre.representWindowOpen,
      defenderId: pre.defenderId,
    };
  }

  /**
   * Checks whether `playerId` currently holds an open re-presentation window following a
   * negated pre-block `choose opponent` effect (REG S. 102).
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} playerId Player attempting to present a blocker.
   * @returns {boolean} True when the defender may present a new character.
   */
  static canDefenderRepresentAfterNegatedChooseOpponent(roomOrState, playerId) {
    const state = this._getState(roomOrState);
    const pre = state?._battleEntryTracker?.preBlockChooseOpponent;
    if (!pre || !pre.negated || !pre.representWindowOpen || pre.representConsumed) {
      return false;
    }
    if (!playerId || playerId !== pre.defenderId || playerId === state?.activePlayer) {
      return false;
    }
    const bf = Array.isArray(state?.battlefield) ? state.battlefield : Array.from(state?.battlefield || []);
    const defenderChars = bf.filter(
      (c) =>
        (c.controllerId || c.originalOwnerId) === playerId &&
        (CombatClassifier.isHero(c) || CombatClassifier.isEvilCharacter(c))
    );
    if (defenderChars.length > 0) return false;

    const activeChars = bf.filter(
      (c) =>
        (c.controllerId || c.originalOwnerId) === state?.activePlayer &&
        (CombatClassifier.isHero(c) || CombatClassifier.isEvilCharacter(c))
    );
    return activeChars.length > 0;
  }

  /** Sets the current battle type (`rescue_attempt` or `battle_challenge`). */
  static setBattleType(roomOrState, battleType) {
    const store = this._ensureStore(roomOrState);
    if (store && battleType) store.battleType = battleType;
  }

  /** Returns the current battle type (defaults to `rescue_attempt`). */
  static getBattleType(roomOrState) {
    const state = this._getState(roomOrState);
    return state?._battleEntryTracker?.battleType || BATTLE_TYPES.RESCUE_ATTEMPT;
  }

  /** Marks a Battle Challenge as declined by the defender (no Lost Soul rescue). */
  static declineBattleChallenge(roomOrState, _defenderId = "") {
    const store = this._ensureStore(roomOrState);
    if (store) {
      store.battleType = BATTLE_TYPES.BATTLE_CHALLENGE;
      store.battleChallengeDeclined = true;
    }
  }

  /** Returns true if the active Battle Challenge was declined. */
  static isBattleChallengeDeclined(roomOrState) {
    const state = this._getState(roomOrState);
    return Boolean(state?._battleEntryTracker?.battleChallengeDeclined);
  }

  /** Captures per-battle tracker metadata for Undo rollback. */
  static snapshotBattleMeta(roomOrState) {
    const state = this._getState(roomOrState);
    const store = state?._battleEntryTracker;
    if (!store) return null;
    return {
      battleType: store.battleType,
      battleChallengeDeclined: Boolean(store.battleChallengeDeclined),
      preBlockChooseOpponent: store.preBlockChooseOpponent
        ? { ...store.preBlockChooseOpponent }
        : null,
    };
  }

  /** Restores per-battle tracker metadata on Undo rollback. */
  static restoreBattleMeta(roomOrState, snapshot) {
    const store = this._ensureStore(roomOrState);
    if (!store || !snapshot) return;
    store.battleType = snapshot.battleType || BATTLE_TYPES.RESCUE_ATTEMPT;
    store.battleChallengeDeclined = Boolean(snapshot.battleChallengeDeclined);
    store.preBlockChooseOpponent = snapshot.preBlockChooseOpponent
      ? { ...snapshot.preBlockChooseOpponent }
      : null;
  }

  /**
   * Resets per-battle metadata at the end of a battle while preserving per-turn entry history
   * so unique characters remain restricted for the rest of the turn.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static resetBattle(roomOrState) {
    const store = this._ensureStore(roomOrState);
    if (!store) return;
    store.battleType = BATTLE_TYPES.RESCUE_ATTEMPT;
    store.battleChallengeDeclined = false;
    store.preBlockChooseOpponent = null;
  }

  /**
   * Resets per-turn battle entry tracking on turn transition and clears `enteredBattleThisTurn`.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {Map<string, object>|null} [cardLookup=null] Optional card lookup map.
   */
  static resetTurn(roomOrState, cardLookup = null) {
    const store = this._ensureStore(roomOrState);
    if (!store) return;
    store.turnEpoch++;
    store.entries = [];
    this.resetBattle(roomOrState);
    if (cardLookup && typeof cardLookup.values === "function") {
      for (const card of cardLookup.values()) {
        if (card?.enteredBattleThisTurn) {
          card.enteredBattleThisTurn = false;
          card._battleRole = "";
        }
      }
    }
  }
}

module.exports = { BattleEntryTracker };

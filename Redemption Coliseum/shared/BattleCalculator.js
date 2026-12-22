/**
 * @module shared/BattleCalculator
 * Pure rule engine module for calculating cumulative battle numbers and determining
 * regular initiative in accordance with official Redemption REG v11.0.0 guidelines.
 */

const {
  BATTLE_STATE_REASON,
  BATTLE_RESOLUTION_OUTCOME,
  BATTLE_TYPES,
} = require("./battleConstants");
const { PHASES } = require("./phases");
const { ProtectionService } = require("./rules/ProtectionService");

class BattleCalculator {
  /**
   * Parses a numeric strength or toughness attribute from a card.
   * Handles string digits, negative modifiers, and falls back to 0 for non-numeric/empty values.
   *
   * @param {string|number|undefined|null} val Raw stat value.
   * @returns {number} Parsed integer stat.
   */
  static parseStat(val) {
    if (typeof val === "number") return Math.round(val);
    if (!val || typeof val !== "string") return 0;
    const parsed = parseInt(val.trim(), 10);
    return isNaN(parsed) ? 0 : parsed;
  }

  /**
   * Retrieves any dynamic stat modifier stored in card counters (e.g. "strength", "toughness").
   *
   * @param {object} card Card object.
   * @param {string} statKey Name of the stat ("strength" or "toughness").
   * @returns {number} Counter bonus or penalty.
   */
  static getCounterModifier(card, statKey) {
    if (!card || !card.counters) return 0;
    const lookup = (key) => {
      if (typeof card.counters.get === "function") {
        return card.counters.get(key);
      }
      return card.counters[key];
    };

    const direct = lookup(statKey);
    const mod = lookup(`${statKey}_mod`);
    let sum = 0;
    if (typeof direct === "number") sum += direct;
    if (typeof mod === "number") sum += mod;
    return sum;
  }

  /**
   * Determines whether a Hero or active battle state grants Site Access (REG v11.1.0 Site Access).
   *
   * @param {object} card Hero card instance (or null to check room-level access only).
   * @param {object|null} [state=null] Optional RoomState schema.
   * @returns {boolean} True if Site Access is active.
   */
  static hasSiteAccess(card, state = null) {
    if (state && state._activeSiteAccess) return true;
    if (!card) return false;
    return Boolean(card.hasSiteAccess || card._siteAccess);
  }

  /**
   * Determines whether a card currently has an active First Strike effect (REG v11.1.0 p. 47).
   *
   * @param {object} card Card instance.
   * @returns {boolean} True if card has active First Strike.
   */
  static hasFirstStrike(card) {
    if (!card) return false;
    if (card.hasFirstStrike || card.firstStrike) return true;
    if (this.getCounterModifier(card, "first_strike") > 0) return true;
    if (
      Array.isArray(card._grantedEffects) &&
      card._grantedEffects.some((g) => String(g?.payload || "").toLowerCase().includes("first strike"))
    ) {
      return true;
    }
    return false;
  }

  /**
   * Evaluates whether a side qualifies to strike first in a mutual destruction state (REG p. 47):
   * one or more characters on that side have active First Strike AND their combined effective
   * strength is greater than or equal to the opposing side's toughness.
   *
   * @param {object} attackSide Side attempting First Strike.
   * @param {object} defendSide Opposing side.
   * @param {Array<object>} battlefield Active battlefield cards.
   * @returns {boolean} True if this side meets First Strike conditions.
   */
  static sideQualifiesForFirstStrike(attackSide, defendSide, battlefield) {
    if (!attackSide || !defendSide) return false;
    const fsChars = (attackSide.characters || []).filter((c) => this.hasFirstStrike(c));
    if (fsChars.length === 0) return false;
    const bf = Array.isArray(battlefield) ? battlefield : [];
    const protContext = bf.length > 0 ? { room: { state: { battlefield: bf } } } : {};
    if (defendSide.characters.length === 0) return false;

    const fsSideStrengthAgainst = (targetChar) =>
      fsChars.reduce(
        (sum, fsCard) =>
          !ProtectionService.isProtected(targetChar, fsCard, "", protContext)
            ? sum + this.getCardStats(fsCard).strength
            : sum,
        0
      );

    return defendSide.characters.every(
      (defChar) => fsSideStrengthAgainst(defChar) >= defendSide.toughness
    );
  }

  /**
   * Computes the effective strength and toughness for an individual card.
   *
   * @param {object} card Card instance.
   * @returns {{ strength: number, toughness: number }} Effective card stats.
   */
  static getCardStats(card) {
    if (!card) return { strength: 0, toughness: 0 };
    const baseStr = this.parseStat(card.Strength);
    const baseTough = this.parseStat(card.Toughness);
    const modStr = this.getCounterModifier(card, "strength");
    const modTough = this.getCounterModifier(card, "toughness");

    return {
      strength: baseStr + modStr,
      toughness: baseTough + modTough,
    };
  }

  /**
   * Determines if a card counts as a character in battle.
   *
   * @param {object} card Card instance.
   * @returns {boolean} True if card is a character.
   */
  static isCharacter(card) {
    if (!card) return false;
    if (card.IsCharacter) return true;
    const typeStr = (card.inGameType || card.Type || "").toString().toLowerCase();
    return typeStr.includes("character") || typeStr.includes("hero") || typeStr === "ec";
  }

  /**
   * Computes the cumulative strength, toughness, and categorized cards for one side of battle.
   *
   * @param {Array<object>} battlefield List of cards on the battlefield.
   * @param {string} sidePlayerId Session ID of the player controlling this side.
   * @returns {object} Side statistics.
   */
  static calculateSide(battlefield, sidePlayerId) {
    if (!Array.isArray(battlefield) || !sidePlayerId) {
      return { strength: 0, toughness: 0, characters: [], enhancements: [], totalCards: 0 };
    }

    const sideCards = battlefield.filter(
      (c) => (c.controllerId || c.originalOwnerId) === sidePlayerId
    );

    let totalStrength = 0;
    let totalToughness = 0;
    const characters = [];
    const enhancements = [];

    for (const card of sideCards) {
      const stats = this.getCardStats(card);
      totalStrength += stats.strength;
      totalToughness += stats.toughness;

      if (this.isCharacter(card)) {
        characters.push(card);
      } else {
        enhancements.push(card);
      }
    }

    return {
      strength: totalStrength,
      toughness: totalToughness,
      characters,
      enhancements,
      totalCards: sideCards.length,
    };
  }

  /**
   * Calculates effective offensive strength considering immunity/protect (REG line 1733).
   *
   * @param {object} attackSide Side attacking.
   * @param {object} defendSide Side defending.
   * @param {Array<object>|null} [battlefield=null] Optional battlefield array for Enhancement inheritance.
   * @returns {number} Effective offensive strength.
   */
  static getEffectiveStrength(attackSide, defendSide, battlefield = null) {
    let effective = 0;
    const bf = Array.isArray(battlefield)
      ? battlefield
      : [
          ...attackSide.characters,
          ...attackSide.enhancements,
          ...defendSide.characters,
          ...defendSide.enhancements,
        ];
    const protContext = bf.length > 0 ? { room: { state: { battlefield: bf } } } : {};
    const allCards = [...attackSide.characters, ...attackSide.enhancements];
    for (const card of allCards) {
      const isBlocked = defendSide.characters.length > 0 &&
        defendSide.characters.every((def) => ProtectionService.isProtected(def, card, "", protContext));
      if (!isBlocked) {
        effective += this.getCardStats(card).strength;
      }
    }
    return effective;
  }

  /**
   * Calculates effective offensive strength directed at a specific defending character,
   * treating strength of cards that the character is immune to or protected from as zero (REG 1802-1803, 1819-1828).
   *
   * @param {object} attackSide Attacking side stats and cards.
   * @param {object} targetChar Defending character being evaluated.
   * @param {Array<object>} battlefield Active battlefield cards for Enhancement inheritance.
   * @returns {number} Effective offensive strength against targetChar.
   */
  static getEffectiveStrengthAgainst(attackSide, targetChar, battlefield) {
    if (!attackSide || !targetChar) return 0;
    const bf = Array.isArray(battlefield) ? battlefield : [];
    const protContext = bf.length > 0 ? { room: { state: { battlefield: bf } } } : {};
    let effective = 0;
    for (const card of [...attackSide.characters, ...attackSide.enhancements]) {
      if (!ProtectionService.isProtected(targetChar, card, "", protContext)) {
        effective += this.getCardStats(card).strength;
      }
    }
    return effective;
  }

  /**
   * Collects character IDs defeated in Step 1 of Battle Resolution due to toughness <= 0 (REG 3342-3343).
   *
   * @private
   * @param {object} side Calculated side statistics.
   * @returns {Set<string>} Character IDs defeated by zero or negative toughness.
   */
  static _collectZeroToughnessDefeated(side) {
    const defeated = new Set();
    if (!side || side.characters.length === 0) return defeated;
    if (side.toughness <= 0) {
      for (const c of side.characters) defeated.add(c.id);
      return defeated;
    }

    const unattachedEnhToughness = side.enhancements
      .filter((enh) => !enh.attachedTo)
      .reduce((sum, enh) => sum + this.getCardStats(enh).toughness, 0);

    for (const c of side.characters) {
      const attachedToughness = side.enhancements
        .filter((enh) => enh.attachedTo === c.id)
        .reduce((sum, enh) => sum + this.getCardStats(enh).toughness, 0);
      const charEffectiveToughness = this.getCardStats(c).toughness + attachedToughness;
      const totalWithUnattached =
        side.characters.length === 1
          ? charEffectiveToughness + unattachedEnhToughness
          : charEffectiveToughness + Math.max(0, unattachedEnhToughness);
      if (totalWithUnattached <= 0) {
        defeated.add(c.id);
      }
    }
    return defeated;
  }

  /**
   * Resolves the official REG Battle Resolution outcome, defeated/surviving characters,
   * pre-discard rescuing heroes, and whether the rescue attempt succeeded.
   *
   * @param {object} params Resolution parameters.
   * @param {Array<object>} params.battlefield Cards currently on the battlefield.
   * @param {string} params.activePlayerId Attacking / rescuing player session ID.
   * @param {string} params.defenderPlayerId Defending / blocking player session ID.
   * @param {string} [params.lastBattleCardPlayerId=""] Last player who played a card in battle.
   * @param {boolean} [params.blockOccurred=false] Whether a blocker entered battle.
   * @param {boolean} [params.rescueAttemptOccurred=false] Whether a Hero entered battle.
   * @param {boolean} [params.rescueAlreadySucceeded=false] Whether a card played in battle already succeeded the rescue.
   * @returns {object} Full battle resolution outcome.
   */
  static resolveOutcome({
    battlefield,
    activePlayerId,
    defenderPlayerId,
    lastBattleCardPlayerId = "",
    blockOccurred = false,
    rescueAttemptOccurred = false,
    rescueAlreadySucceeded = false,
    battleType = BATTLE_TYPES.RESCUE_ATTEMPT,
    battleChallengeDeclined = false,
  }) {
    const bf = Array.isArray(battlefield) ? battlefield : [];
    const rescuer = this.calculateSide(bf, activePlayerId);
    const blocker = this.calculateSide(bf, defenderPlayerId);
    const rescuingHeroes = [...rescuer.characters];

    // Step 1 (REG 3342-3343): Discard characters with effective toughness <= 0
    const step1Defeated = new Set([
      ...this._collectZeroToughnessDefeated(rescuer),
      ...this._collectZeroToughnessDefeated(blocker),
    ]);

    const activeBattlefield = bf.filter(
      (c) => !step1Defeated.has(c.id) && !(c.attachedTo && step1Defeated.has(c.attachedTo))
    );
    const postStep1Rescuer = this.calculateSide(activeBattlefield, activePlayerId);
    const postStep1Blocker = this.calculateSide(activeBattlefield, defenderPlayerId);
    const defeatedCharacterIds = new Set(step1Defeated);

    let outcome = BATTLE_RESOLUTION_OUTCOME.NO_BATTLE;
    let stateReason = BATTLE_STATE_REASON.NO_BATTLE;
    let rescueAttemptSuccessful = false;
    const hadRescueAttempt = rescueAttemptOccurred || rescuingHeroes.length > 0;

    // Step 2 (REG 3344-3346 & 1819-1834): Determine defeated characters and outcome
    if (postStep1Rescuer.characters.length === 0 && postStep1Blocker.characters.length === 0) {
      if (rescueAttemptOccurred || rescuer.characters.length > 0 || blocker.characters.length > 0) {
        outcome = BATTLE_RESOLUTION_OUTCOME.MUTUAL_REMOVAL;
      }
    } else if (postStep1Rescuer.characters.length > 0 && postStep1Blocker.characters.length === 0) {
      outcome = BATTLE_RESOLUTION_OUTCOME.HERO_WINS;
      stateReason =
        blockOccurred || blocker.characters.length > 0
          ? BATTLE_STATE_REASON.RESCUER_UNOPPOSED
          : BATTLE_STATE_REASON.UNBLOCKED;
      rescueAttemptSuccessful = hadRescueAttempt && !rescueAlreadySucceeded;
    } else if (postStep1Rescuer.characters.length === 0 && postStep1Blocker.characters.length > 0) {
      outcome = BATTLE_RESOLUTION_OUTCOME.EVIL_WINS;
      stateReason = BATTLE_STATE_REASON.BLOCKER_UNOPPOSED;
    } else {
      for (const hero of postStep1Rescuer.characters) {
        if (this.getEffectiveStrengthAgainst(postStep1Blocker, hero, activeBattlefield) >= postStep1Rescuer.toughness) {
          defeatedCharacterIds.add(hero.id);
        }
      }
      for (const ec of postStep1Blocker.characters) {
        if (this.getEffectiveStrengthAgainst(postStep1Rescuer, ec, activeBattlefield) >= postStep1Blocker.toughness) {
          defeatedCharacterIds.add(ec.id);
        }
      }

      const allHeroesDefeated = postStep1Rescuer.characters.every((c) => defeatedCharacterIds.has(c.id));
      const allEvilsDefeated = postStep1Blocker.characters.every((c) => defeatedCharacterIds.has(c.id));

      if (allHeroesDefeated && allEvilsDefeated) {
        const heroFirstStrike = this.sideQualifiesForFirstStrike(postStep1Rescuer, postStep1Blocker, activeBattlefield);
        const evilFirstStrike = this.sideQualifiesForFirstStrike(postStep1Blocker, postStep1Rescuer, activeBattlefield);

        if (heroFirstStrike && !evilFirstStrike) {
          for (const h of postStep1Rescuer.characters) defeatedCharacterIds.delete(h.id);
          outcome = BATTLE_RESOLUTION_OUTCOME.HERO_WINS;
          stateReason = BATTLE_STATE_REASON.LOSING_NUMBERS;
          rescueAttemptSuccessful = hadRescueAttempt && !rescueAlreadySucceeded;
        } else if (evilFirstStrike && !heroFirstStrike) {
          for (const ec of postStep1Blocker.characters) defeatedCharacterIds.delete(ec.id);
          outcome = BATTLE_RESOLUTION_OUTCOME.EVIL_WINS;
          stateReason = BATTLE_STATE_REASON.LOSING_NUMBERS;
        } else {
          outcome = BATTLE_RESOLUTION_OUTCOME.MUTUAL_DESTRUCTION;
          stateReason = BATTLE_STATE_REASON.MUTUAL_DESTRUCTION;
          rescueAttemptSuccessful = hadRescueAttempt && !rescueAlreadySucceeded;
        }
      } else if (allEvilsDefeated && !allHeroesDefeated) {
        outcome = BATTLE_RESOLUTION_OUTCOME.HERO_WINS;
        stateReason = BATTLE_STATE_REASON.LOSING_NUMBERS;
        rescueAttemptSuccessful = hadRescueAttempt && !rescueAlreadySucceeded;
      } else if (allHeroesDefeated && !allEvilsDefeated) {
        outcome = BATTLE_RESOLUTION_OUTCOME.EVIL_WINS;
        stateReason = BATTLE_STATE_REASON.LOSING_NUMBERS;
      } else {
        outcome = BATTLE_RESOLUTION_OUTCOME.STALEMATE;
        stateReason = BATTLE_STATE_REASON.STALEMATE;
      }
    }

    if (battleType === BATTLE_TYPES.BATTLE_CHALLENGE || battleChallengeDeclined) {
      rescueAttemptSuccessful = false;
    }

    const survivingCharacterIds = new Set(
      [...rescuer.characters, ...blocker.characters]
        .filter((c) => !defeatedCharacterIds.has(c.id))
        .map((c) => c.id)
    );

    return {
      outcome,
      stateReason,
      rescuer,
      blocker,
      defeatedCharacterIds,
      survivingCharacterIds,
      rescuingHeroes,
      rescueAttemptSuccessful,
      lastBattleCardPlayerId,
    };
  }

  /**
   * Evaluates the complete battle state, cumulative numbers, and regular initiative.
   *
   * @param {object} params Evaluation parameters.
   * @param {Array<object>} params.battlefield Array of cards on battlefield.
   * @param {string} params.activePlayerId Rescuer / attacker session ID.
   * @param {string} params.defenderPlayerId Blocker / defender session ID.
   * @param {string} [params.lastBattleCardPlayerId=""] Player who played the last card in battle.
   * @param {string} [params.currentPhase=PHASES.BATTLE] Current game phase.
   * @returns {object} Full battle evaluation result.
   */
  static evaluateBattle({
    battlefield,
    activePlayerId,
    defenderPlayerId,
    lastBattleCardPlayerId = "",
    currentPhase = PHASES.BATTLE,
    blockOccurred = false,
  }) {
    const emptyResult = (reason, description) => ({
      rescuer: { strength: 0, toughness: 0, characters: [], enhancements: [], totalCards: 0 },
      blocker: { strength: 0, toughness: 0, characters: [], enhancements: [], totalCards: 0 },
      initiativePlayerId: "",
      stateReason: reason,
      description,
    });

    if (currentPhase !== PHASES.BATTLE) {
      return emptyResult(BATTLE_STATE_REASON.NO_BATTLE, "Outside Battle Phase");
    }

    const rescuer = this.calculateSide(battlefield, activePlayerId);
    const blocker = this.calculateSide(battlefield, defenderPlayerId);

    // 1. Both sides empty (awaiting initial character entry in battle phase)
    if (rescuer.totalCards === 0 && blocker.totalCards === 0) {
      return emptyResult(BATTLE_STATE_REASON.NO_BATTLE, "Battle Phase: Awaiting Attacker");
    }

    // 2. Rescuer has characters, Blocker has none (unblocked attack or blocker was removed)
    if (rescuer.characters.length > 0 && blocker.characters.length === 0) {
      if (blockOccurred) {
        return {
          rescuer,
          blocker,
          initiativePlayerId: "",
          stateReason: BATTLE_STATE_REASON.RESCUER_UNOPPOSED,
          description: "Blocker Removed (Rescue Successful)",
        };
      }
      return {
        rescuer,
        blocker,
        initiativePlayerId: "",
        stateReason: BATTLE_STATE_REASON.UNBLOCKED,
        description: "Rescue Attempt Unblocked (Awaiting Blocker)",
      };
    }

    // 3. Blocker has characters, Rescuer has none (all heroes removed from battle)
    if (rescuer.characters.length === 0 && blocker.characters.length > 0) {
      return {
        rescuer,
        blocker,
        initiativePlayerId: "",
        stateReason: BATTLE_STATE_REASON.BLOCKER_UNOPPOSED,
        description: "Hero Removed (Rescue Failed)",
      };
    }

    // 4. Opposed battle: Both sides have characters! Evaluate numbers comparison
    if (rescuer.characters.length > 0 && blocker.characters.length > 0) {
      const rescuerOffensiveStrength = this.getEffectiveStrength(rescuer, blocker, battlefield);
      const blockerOffensiveStrength = this.getEffectiveStrength(blocker, rescuer, battlefield);

      const rescuerDefeatsBlocker = rescuerOffensiveStrength >= blocker.toughness;
      const blockerDefeatsRescuer = blockerOffensiveStrength >= rescuer.toughness;

      // 4a. Mutual Destruction (Both reach opposing toughness; check REG First Strike)
      if (rescuerDefeatsBlocker && blockerDefeatsRescuer) {
        const heroFirstStrike = this.sideQualifiesForFirstStrike(rescuer, blocker, battlefield);
        const evilFirstStrike = this.sideQualifiesForFirstStrike(blocker, rescuer, battlefield);

        if (heroFirstStrike && !evilFirstStrike) {
          return {
            rescuer,
            blocker,
            initiativePlayerId: defenderPlayerId,
            stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS,
            description: "Initiative: Blocker losing by First Strike",
          };
        }
        if (evilFirstStrike && !heroFirstStrike) {
          return {
            rescuer,
            blocker,
            initiativePlayerId: activePlayerId,
            stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS,
            description: "Initiative: Rescuer losing by First Strike",
          };
        }

        const nonLastPlayerId =
          lastBattleCardPlayerId === activePlayerId
            ? defenderPlayerId
            : activePlayerId;

        return {
          rescuer,
          blocker,
          initiativePlayerId: nonLastPlayerId,
          stateReason: BATTLE_STATE_REASON.MUTUAL_DESTRUCTION,
          description: "Initiative: Mutual Destruction (Opponent played last card)",
        };
      }

      // 4b. Stalemate (Neither side reaches opposing toughness)
      if (!rescuerDefeatsBlocker && !blockerDefeatsRescuer) {
        const nonLastPlayerId =
          lastBattleCardPlayerId === activePlayerId
            ? defenderPlayerId
            : activePlayerId;

        return {
          rescuer,
          blocker,
          initiativePlayerId: nonLastPlayerId,
          stateReason: BATTLE_STATE_REASON.STALEMATE,
          description: "Initiative: Stalemate (Opponent played last card)",
        };
      }

      // 4c. Rescuer winning, Blocker losing -> Blocker receives initiative
      if (rescuerDefeatsBlocker && !blockerDefeatsRescuer) {
        return {
          rescuer,
          blocker,
          initiativePlayerId: defenderPlayerId,
          stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS,
          description: "Initiative: Blocker losing by numbers",
        };
      }

      // 4d. Blocker winning, Rescuer losing -> Rescuer receives initiative
      return {
        rescuer,
        blocker,
        initiativePlayerId: activePlayerId,
        stateReason: BATTLE_STATE_REASON.LOSING_NUMBERS,
        description: "Initiative: Rescuer losing by numbers",
      };
    }

    // Fallback if cards exist without characters (e.g. lingering cards)
    return {
      rescuer,
      blocker,
      initiativePlayerId: "",
      stateReason: BATTLE_STATE_REASON.NO_BATTLE,
      description: "Battle Phase: Incomplete combatants",
    };
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { BattleCalculator };
}

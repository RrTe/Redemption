// server/src/ast/PlayLegalityHelper.js
const { ZONES } = require("../../../shared/zones");
const { PHASES } = require("../../../shared/phases");
const { CombatRules } = require("../../../shared/rules/CombatRules");
const { MovementRules, PLAY_RULE_ERRORS } = require("../../../shared/rules/MovementRules");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const { BattleCharacterClassifier } = require("../services/BattleCharacterClassifier");
const { RestrictService } = require("../services/RestrictService");
const { AST_ACTIONS, AST_ZONE_OWNERS } = require("../../../shared/astConstants");

/**
 * Pure helper evaluating Redemption destination resolution and play legality
 * for AST `play` effects (REG v11.1.0 S. 61, 117; Rulebook S. 16, 21).
 */
class PlayLegalityHelper {
  /**
   * Resolves the destination player who receives `card` when played into `toZone`.
   * Honors explicit `effect.destination_owner` ("opponent", "owner", "controller").
   *
   * @param {object|null} room Active game room.
   * @param {object|null} actingPlayer Player executing the play effect.
   * @param {object|null} card Card instance being played.
   * @param {object} [effect={}] AST play effect definition.
   * @param {string} [toZone=""] Resolved destination zone constant from `ZONES`.
   * @returns {object|null} Player state receiving the played card.
   */
  static resolveDestinationPlayer(room, actingPlayer, card, effect = {}, toZone = "") {
    const destOwner = String(effect?.destination_owner || "").toLowerCase().trim();
    const players = room?.state?.players;
    const findOpponent = () =>
      players && actingPlayer
        ? Array.from(players.values()).find((p) => p.sessionId !== actingPlayer.sessionId) || null
        : null;
    const cardOwnerId = card?.originalOwnerId || card?.ownerId;
    const cardOwner = (cardOwnerId && players?.get?.(cardOwnerId)) || null;

    if (destOwner === AST_ZONE_OWNERS.OPPONENT) {
      return findOpponent() || actingPlayer;
    }
    if (destOwner === AST_ZONE_OWNERS.OWNER) {
      return cardOwner || actingPlayer;
    }
    if (destOwner === AST_ZONE_OWNERS.CONTROLLER) {
      return actingPlayer;
    }
    if (toZone === ZONES.LAND_OF_BONDAGE) {
      return cardOwner || actingPlayer;
    }
    return actingPlayer;
  }

  /**
   * Resolves the effective destination zone for playing `card`.
   *
   * @param {object} card Card instance to play.
   * @param {object} [effect={}] AST play effect definition.
   * @param {object} [room=null] Active game room.
   * @param {object} [player=null] Acting player.
   * @returns {string} Destination zone constant from `ZONES`.
   */
  static resolvePlayDestination(card, effect = {}, room = null, player = null) {
    if (MovementRules.isLostSoul(card)) return ZONES.LAND_OF_BONDAGE;
    if (CombatRules.isDominant(card)) return ZONES.TERRITORY;

    const dest = String(effect?.destination || "").toLowerCase().trim();
    if (dest === "battle" || dest === "battlefield") return ZONES.BATTLEFIELD;
    if (dest === "artifact") return ZONES.ARTIFACT;
    if (dest === "territory") return ZONES.TERRITORY;
    if (dest === "land_of_bondage") return ZONES.LAND_OF_BONDAGE;

    const typeText = String(card?.inGameType || card?.Type || "").toLowerCase().trim();
    const isCovenantOrCurse = typeText.includes("covenant") || typeText.includes("curse");
    const isPureArtifact = typeText === "artifact";
    const isEnhancement = CombatRules.isGoodEnhancement(card) || CombatRules.isEvilEnhancement(card);
    if (isEnhancement && room?.state?.currentPhase === PHASES.BATTLE && player) {
      if (this.findMatchingBattleCharacter(card, room, player)) {
        return ZONES.BATTLEFIELD;
      }
    }
    if (isCovenantOrCurse || isPureArtifact) {
      return ZONES.ARTIFACT;
    }
    return ZONES.TERRITORY;
  }

  /**
   * Validates Redemption play legality for a candidate card and destination zone.
   *
   * @param {object} card Candidate card instance.
   * @param {string} toZone Target destination zone.
   * @param {object} room Active game room.
   * @param {object} player Acting player.
   * @param {object} [options={}] Optional flags (`fromZone`).
   * @returns {{ valid: boolean, reason?: string, hostCharacter?: object|null }} Legality result.
   */
  static validatePlayLegality(card, toZone, room, player, options = {}) {
    if (!card || !toZone || !room?.state || !player) {
      return { valid: false, reason: "Missing play context" };
    }
    if (options.sourceCard && card.id && card.id === options.sourceCard.id && !options.allowSelfPlay) {
      return { valid: false, reason: "A card cannot play itself!" };
    }
    const fromZone = options.fromZone || card.zone;
    const effectiveToZone = options.isManualPlay
      ? MovementRules.resolveArtifactDropZone(card, fromZone, toZone, {
        ...options,
        actingPlayerId: player.sessionId,
        targetPlayerId: options.targetPlayerId || player.sessionId,
      })
      : toZone;
    toZone = effectiveToZone;
    if (fromZone === toZone) {
      return { valid: false, reason: "Card is already in destination zone" };
    }

    const isArena = Boolean(room.state.isArenaMode ?? room.state.isSandboxMode);
    if (fromZone === ZONES.RESERVE && !isArena && typeof room.state.round === "number") {
      const r1 = MovementRules.reserveFirstRoundRule({ fromZone: ZONES.RESERVE, toZone, state: room.state });
      if (!r1.valid) return { valid: false, reason: r1.error };
    }

    if (options.isManualPlay && !isArena) {
      const phaseCtx = {
        card,
        effectiveCard: card,
        fromZone,
        toZone,
        state: room.state,
        cardControllerId: card.controllerId || player.sessionId,
        targetPlayerId: options.targetPlayerId || player.sessionId,
        options: { ...options, actingPlayerId: player.sessionId },
        isArena,
      };
      const chronicleCheck = CombatRules.chronicleLockRule(phaseCtx);
      if (!chronicleCheck.valid) return { valid: false, reason: chronicleCheck.error };
      const phaseCheck = MovementRules.manualPhaseAndTerritoryEnhRule(phaseCtx);
      if (!phaseCheck.valid) return { valid: false, reason: phaseCheck.error };
    }

    const playRestrict = RestrictService.checkRestriction(room, {
      action: AST_ACTIONS.PLAY,
      playerId: player.sessionId,
      card,
      fromZone,
      toZone,
    });
    if (playRestrict.restricted) {
      return { valid: false, reason: playRestrict.reason };
    }

    if (toZone === ZONES.BATTLEFIELD && (BattleCharacterClassifier.isHero(card) || BattleCharacterClassifier.isEvilCharacter(card))) {
      const isAttacker = player.sessionId === room.state.activePlayer;
      const battleRestrict = RestrictService.checkRestriction(room, {
        action: isAttacker ? "attack" : "block",
        playerId: player.sessionId,
        card,
        fromZone,
        toZone,
      });
      if (battleRestrict.restricted) {
        return { valid: false, reason: battleRestrict.reason };
      }
    }

    const isGoodEnh = CombatRules.isGoodEnhancement(card);
    const isEvilEnh = CombatRules.isEvilEnhancement(card);
    const isEnh = isGoodEnh || isEvilEnh;
    const isHero = BattleCharacterClassifier.isHero(card);
    const isEvilChar = BattleCharacterClassifier.isEvilCharacter(card);
    const isChar = isHero || isEvilChar;

    if (toZone === ZONES.BATTLEFIELD) {
      if (!isArena && room.state.currentPhase !== PHASES.BATTLE) {
        return { valid: false, reason: "Only allowed during Battle!" };
      }
      const condCheck = CombatRules.conditionGuardRule({ card, toZone: ZONES.BATTLEFIELD, state: room.state });
      if (!condCheck.valid) return condCheck;

      if (!isArena) {
        const isAttacker = player.sessionId === room.state.activePlayer;
        if (isChar) {
          if (isAttacker && !isHero) return { valid: false, reason: "Evil cards cannot attack!" };
          if (!isAttacker && !isEvilChar) return { valid: false, reason: "Good cards cannot block!" };

          const uniqueCheck = BattleEntryTracker.canUniqueCharacterEnterBattle(room.state, card, { fromZone });
          if (!uniqueCheck.valid) return uniqueCheck;

          const bfChars = (room.state.battlefield || []).filter(
            (bc) => BattleCharacterClassifier.isHero(bc) || BattleCharacterClassifier.isEvilCharacter(bc)
          );
          if (bfChars.length === 0 && room.state.activePlayer && !isAttacker) {
            return {
              valid: false,
              reason: "Only a character controlled by the active player can enter an empty Field of Battle!",
            };
          }
          return { valid: true, hostCharacter: null };
        }
        if (isEnh) {
          if (isAttacker && !isGoodEnh) return { valid: false, reason: "Evil enhancements cannot be played by attacker!" };
          if (!isAttacker && !isEvilEnh) return { valid: false, reason: "Good enhancements cannot be played by blocker!" };
          const host = this.findMatchingBattleCharacter(card, room, player);
          if (!host) return { valid: false, reason: "Brigade or character mismatch in battle!" };
          return { valid: true, hostCharacter: host };
        }
        return { valid: false, reason: "Invalid card for battle!" };
      }
    }

    const isCovenantOrCurse = MovementRules.isCovenantOrCurse(card);
    if (toZone === ZONES.TERRITORY && isCovenantOrCurse && !isArena) {
      return {
        valid: false,
        reason: PLAY_RULE_ERRORS.COVENANT_CURSE_OUTSIDE_BATTLE,
      };
    }
    if (toZone === ZONES.TERRITORY && isEnh && !isArena) {
      const isWeapon = MovementRules.isWeaponClass(card);
      const isTerritoryClass = MovementRules.isTerritoryClass(card);
      const host = isWeapon && !isTerritoryClass
        ? MovementRules.findMatchingTerritoryCharacter(card, player, { requireWarrior: true })
        : this.findMatchingTerritoryCharacter(card, player);
      if (isTerritoryClass && !isWeapon) {
        if (!host) {
          return { valid: false, reason: PLAY_RULE_ERRORS.TERRITORY_ENH_REQUIRES_MATCH };
        }
        const usedTc = room.state?._turnPlayedTerritoryEnhancements?.[player.sessionId] || 0;
        if (usedTc >= 1) {
          return { valid: false, reason: PLAY_RULE_ERRORS.TERRITORY_ENH_LIMIT };
        }
      } else if (isWeapon && !isTerritoryClass) {
        if (options.isManualPlay && !host) {
          return { valid: false, reason: PLAY_RULE_ERRORS.WEAPON_ENH_REQUIRES_WARRIOR };
        }
      } else if (!isWeapon && !host) {
        return { valid: false, reason: "No matching character or brigade in territory for enhancement!" };
      }
      return { valid: true, hostCharacter: host || null };
    }

    return { valid: true, hostCharacter: null };
  }

  /**
   * Finds a matching-alignment and matching-brigade character controlled by `player` in Battle.
   *
   * @param {object} enhCard Enhancement card.
   * @param {object} room Active game room.
   * @param {object} player Acting player.
   * @returns {object|null} Matching character or null.
   */
  static findMatchingBattleCharacter(enhCard, room, player) {
    const isGoodEnh = CombatRules.isGoodEnhancement(enhCard);
    const isEvilEnh = CombatRules.isEvilEnhancement(enhCard);
    return (room?.state?.battlefield || []).find((c) => {
      if ((c.controllerId || c.ownerId) !== player.sessionId) return false;
      const aligns =
        (isGoodEnh && BattleCharacterClassifier.isHero(c)) ||
        (isEvilEnh && BattleCharacterClassifier.isEvilCharacter(c));
      return aligns && CombatRules.canEnhancementMatchCharacter(enhCard, c);
    }) || null;
  }

  /**
   * Finds a matching-alignment and matching-brigade character controlled by `player` in Territory.
   *
   * @param {object} enhCard Enhancement card.
   * @param {object} player Acting player.
   * @returns {object|null} Matching character or null.
   */
  static findMatchingTerritoryCharacter(enhCard, player) {
    return MovementRules.findMatchingTerritoryCharacter(enhCard, player);
  }
}

module.exports = { PlayLegalityHelper };

// server/src/ast/TargetSelectionService.js
const { ZONES } = require("../../../shared/zones");
const { PHASES } = require("../../../shared/phases");
const {
  AST_SELECTION_MODES,
  AST_SCOPES,
  AST_ZONE_OWNERS,
  AST_ACTIONS,
} = require("../../../shared/astConstants");
const { BattleCharacterClassifier } = require("../services/BattleCharacterClassifier");
const { ProtectionService } = require("../../../shared/rules/ProtectionService");
const { AbilityModifierService } = require("../../../shared/rules/AbilityModifierService");
const logger = require("../utils/logger");
const { MovementRules } = require("../../../shared/rules/MovementRules");
const { CombatRules } = require("../../../shared/rules/CombatRules");
const { CombatClassifier } = require("../../../shared/rules/CombatClassifier");
const { BattleEntryTracker } = require("../../../shared/rules/BattleEntryTracker");
const { StatFilterEvaluator } = require("../../../shared/rules/StatFilterEvaluator");
const { GenderEvaluator } = require("../../../shared/rules/GenderEvaluator");
const { SideAttributeEvaluator, CANONICAL_CLASSES } = require("../../../shared/rules/SideAttributeEvaluator");
const { SelectorComposer } = require("../../../shared/rules/SelectorComposer");
const { StateFilterEvaluator } = require("../../../shared/rules/StateFilterEvaluator");
const { RelativeFilterEvaluator } = require("../../../shared/rules/RelativeFilterEvaluator");
const { parseTargetCount } = require("./TargetCountResolver");
const { SpecialTargetingRules } = require("./SpecialTargetingRules");
const { ContextScopeHelper } = require("./ContextScopeHelper");
const { PlayLegalityHelper } = require("./PlayLegalityHelper");
const { PhasePlayTracker } = require("../services/PhasePlayTracker");
const {
  matchesCardType,
  matchesTargetType,
  matchesCardSubtype,
  isBaseCardType,
  matchesEnhancementAlignmentViaHierarchy,
  resolveActiveSideIndex,
} = require("../../../shared/cardHierarchy");
const { normalizeTypeName } = require("../../../shared/sideResolution");

const RESERVE_REMOVAL_ACTIONS = [
  AST_ACTIONS.TAKE,
  AST_ACTIONS.TOPDECK,
  AST_ACTIONS.UNDERDECK,
  AST_ACTIONS.BOUNCE,
  AST_ACTIONS.DISCARD,
  AST_ACTIONS.BANISH,
  AST_ACTIONS.PLACE,
  AST_ACTIONS.SEARCH,
  AST_ACTIONS.PLAY,
  AST_ACTIONS.ACTIVATE_ARTIFACT,
  AST_ACTIONS.BAND,
  AST_ACTIONS.ADD_TO_BATTLE,
  AST_ACTIONS.SHUFFLE,
  AST_ACTIONS.CAPTURE,
  AST_ACTIONS.SET_ASIDE,
  AST_ACTIONS.EXCHANGE,
];

const SEARCHABLE_PILE_ZONES = [
  ZONES.RESERVE,
  ZONES.DECK,
  ZONES.DISCARD,
  ZONES.BANISH,
  ZONES.ARTIFACT,
];

const EITHER_PRIVATE_CHOICE_ZONES = [
  ...SEARCHABLE_PILE_ZONES,
  ZONES.HAND,
];

const EITHER_PRIVATE_CHOICE_MODES = [
  AST_SELECTION_MODES.AUTOMATIC_ALL,
  AST_SELECTION_MODES.AUTOMATIC_NEXT,
  AST_SELECTION_MODES.AUTOMATIC_LAST,
];

const INTERACTIVE_PILE_ZONES = [
  ZONES.RESERVE,
  ZONES.DECK,
  ZONES.DISCARD,
  ZONES.BANISH,
];

const IN_PLAY_SURFACE_ZONES = new Set([
  ZONES.BATTLEFIELD,
  ZONES.TERRITORY,
  ZONES.ARTIFACT,
  ZONES.SET_ASIDE,
  ZONES.LAND_OF_BONDAGE,
]);

const NEUTRAL_ONLY_TYPES = new Set([
  "artifact",
  "site",
  "fortress",
  "city",
  "lostsoul",
  "lostsoultoken",
]);
const GOOD_ONLY_TYPES = new Set(["hero", "herotoken", "ge", "goodenhancement"]);
const EVIL_ONLY_TYPES = new Set(["evilcharacter", "evilcharactertoken", "ee", "evilenhancement"]);

const CONSTRAINT_IDENT_REGEX = /^(?:non-warrior(?:\s+class)?|non-weapon(?:\s+class)?|except\s+(?:(?:a|an)\s+)?(?:human|non-human|warrior(?:\s+class)?|weapon(?:\s+class)?|good\s+warriors?|good\s+weapons?|lost\s+souls?))$/i;
const STATE_IDENT_REGEX = /^(?:blocking|attacking)$/i;

/**
 * Service for querying and evaluating valid targets according to card AST rules.
 * Pure and deterministic: inspects RoomState and returns eligible targets without direct mutation.
 */
class TargetSelectionService {
  /**
   * Returns true if a card is logically set aside (either via flag or active `setaside` counter).
   *
   * @param {object} card Card instance.
   * @returns {boolean} True when card is currently set aside.
   */
  static isCardSetAside(card) {
    return SpecialTargetingRules.isCardSetAside(card);
  }

  /**
   * Returns cards logically belonging to `zoneName` for `playerState`, keeping set-aside cards
   * physically rendered in `territory` while treating them logically as `set_aside`.
   *
   * @param {import('../../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} playerState Target player state.
   * @param {string} zoneName Zone identifier.
   * @returns {Array<object>} Logical card list for scanning.
   */
  static getLogicalZoneCards(room, playerState, zoneName) {
    if (!playerState) return [];
    if (zoneName === ZONES.BATTLEFIELD) {
      return (room?.state?.battlefield || []).filter(
        (c) => (c.controllerId || c.ownerId) === playerState.sessionId
      );
    }
    if (zoneName === ZONES.TERRITORY) {
      return (playerState[ZONES.TERRITORY] || []).filter((c) => !this.isCardSetAside(c));
    }
    if (zoneName === ZONES.SET_ASIDE) {
      const seen = new Set();
      const result = [];
      for (const c of playerState[ZONES.TERRITORY] || []) {
        if (this.isCardSetAside(c) && !seen.has(c.id)) {
          seen.add(c.id);
          result.push(c);
        }
      }
      for (const c of playerState[ZONES.SET_ASIDE] || []) {
        if (c && !seen.has(c.id)) {
          seen.add(c.id);
          result.push(c);
        }
      }
      return result;
    }
    return playerState[zoneName] || [];
  }

  /**
   * Evaluates valid target cards or piles based on AST target definitions.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room instance.
   * @param {object} actingPlayer Player executing the ability.
   * @param {object} [targetDef={}] Target definition from AST.
   * @param {object} [context={}] Additional context (e.g. sourceCard, actionType).
   * @returns {{
   *   targetType: "card" | "pile",
   *   eligibleCardIds: string[],
   *   eligiblePiles: Array<{ id: string, label: string, ownerId: string, zone: string }>,
   *   requiresSelection: boolean,
   *   minTargets: number,
   *   maxTargets: number,
   *   canCancel: boolean,
   *   promptText: string
   * }} Evaluated target resolution details.
   */
  static resolveEligibleTargets(room, actingPlayer, targetDef = {}, context = {}) {
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const scope = hasAnyOf
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY)
      : (targetDef.scope || AST_SCOPES.IN_PLAY);
    const targetType = targetDef.target_type || "";
    const effectiveZoneOwner = hasAnyOf
      ? SelectorComposer.resolveScanZoneOwner(targetDef)
      : targetDef.zone_owner;
    const playersToScan = this._getPlayersToScan(room, actingPlayer, effectiveZoneOwner, context);
    const initialCount = parseTargetCount(targetDef);
    const isManualOpponent = targetDef.selection_mode === AST_SELECTION_MODES.MANUAL_OPPONENT;
    const isManual =
      targetDef.selection_mode === AST_SELECTION_MODES.MANUAL_CONTROLLER || isManualOpponent;

    let selectingPlayerId = actingPlayer?.sessionId || "";
    if (isManualOpponent && room?.state?.players) {
      const opponent = Array.from(room.state.players.values()).find(
        (p) => p.sessionId !== actingPlayer?.sessionId
      );
      if (opponent) {
        selectingPlayerId = opponent.sessionId;
      }
    }

    const action = context.actionType || context.action || targetDef.action;
    const skipProtection = Boolean(
      context.skipProtection ||
      this._hasRegardlessModifier(context) ||
      action === "condition_check"
    );
    const filterBaseContext = skipProtection ? { ...context, skipProtection: true } : context;
    const hasExplicitBranchScope = hasAnyOf && targetDef.any_of.some((b) => Array.isArray(b.scope) ? b.scope.length > 0 : Boolean(b.scope));
    const hasExplicitScope = Boolean(
      (Array.isArray(targetDef.scope) && targetDef.scope.length > 0) ||
      (typeof targetDef.scope === "string" && targetDef.scope.trim()) ||
      hasExplicitBranchScope
    );

    // 0. Automatic self-targeting (REG lines 420-435): evaluate only context.sourceCard against scope/filters.
    // Note: Some upstream condition_check nodes encode "if used by <character>" / "if equipped with <weapon>"
    // using selection_mode: "automatic_self" with a target_type incompatible with sourceCard's own type;
    // in that case fall through to zone scanning so the related card is evaluated.
    const rawSelfType = String(targetDef.target_type || "").toLowerCase().trim();
    const isConditionIncompatibleSelfType = Boolean(
      action === "condition_check" &&
      (context.sourceCard || context.card) &&
      rawSelfType &&
      !["self", "this card", "card", "any", "all"].includes(rawSelfType) &&
      !SpecialTargetingRules.matchesSelfTarget(context.sourceCard || context.card, { target_type: targetDef.target_type })
    );
    if (targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF && !isConditionIncompatibleSelfType) {
      const sourceCard = context.sourceCard || context.card || null;
      const eligibleCardIds = [];
      let selfZone = undefined;
      if (sourceCard) {
        const isInBf = Boolean(
          sourceCard.zone === ZONES.BATTLEFIELD ||
          room?.state?.battlefield?.some?.((bc) => bc?.id === sourceCard.id)
        );
        const logicalZone = this.isCardSetAside(sourceCard)
          ? ZONES.SET_ASIDE
          : (isInBf ? ZONES.BATTLEFIELD : sourceCard.zone);
        selfZone = logicalZone;
        const allowedZones = this.resolveZonesForAction(
          hasExplicitScope ? scope : undefined,
          action,
          targetDef
        );
        const srcOwnerId = sourceCard.controllerId || sourceCard.ownerId || "";
        const ownerAllowed =
          !srcOwnerId ||
          playersToScan.length === 0 ||
          playersToScan.some((p) => p.sessionId === srcOwnerId);
        const zoneAllowed = !logicalZone || allowedZones.includes(logicalZone);
        if (
          ownerAllowed &&
          zoneAllowed &&
          this.matchesFilter(sourceCard, targetDef, {
            ...filterBaseContext,
            room,
            actingPlayer,
            sourceCard,
            candidateZone: logicalZone,
            candidateOwnerId: srcOwnerId,
          })
        ) {
          eligibleCardIds.push(sourceCard.id);
        }
      }
      return {
        targetType: "card",
        targetZone: selfZone,
        isPileTarget: false,
        hasSearchableNonEmptyPile: false,
        selectingPlayerId,
        searchedPiles: [],
        blockedByRound1Reserve: false,
        canInspectOpponentReserve: false,
        eligibleCardIds,
        eligiblePiles: [],
        requiresSelection: false,
        minTargets: eligibleCardIds.length,
        maxTargets: eligibleCardIds.length,
        canCancel: Boolean(targetDef.can_cancel),
        promptText: targetDef.prompt_text || "",
      };
    }

    // 1. Evaluate Pile-Targeting effects (e.g. deck/discard/reserve targeting)
    if (this._isPileTargeting(scope, targetType, targetDef, context)) {
      const eligiblePiles = [];
      const scopes = this._normalizeScopes(scope);
      let pileZone = ZONES.DECK;
      let pileLabelSuffix = "Deck";
      if (scopes.some((s) => s === "discard_pile" || s === "discard")) {
        pileZone = ZONES.DISCARD;
        pileLabelSuffix = "Discard";
      } else if (scopes.some((s) => s === "reserve_pile" || s === "reserve")) {
        pileZone = ZONES.RESERVE;
        pileLabelSuffix = "Reserve";
      } else if (scopes.some((s) => s === "banish_pile" || s === "banish")) {
        pileZone = ZONES.BANISH;
        pileLabelSuffix = "Banish";
      }

      for (const p of playersToScan) {
        const isSelf = p.sessionId === actingPlayer.sessionId;
        const pileLabel = isSelf ? `My ${pileLabelSuffix}` : `${p.name}'s ${pileLabelSuffix}`;

        // Check if the pile is protected from sourceCard
        if (!skipProtection && context.sourceCard) {
          const zoneProt = ProtectionService.explainZoneProtection(room, p, pileZone, context.sourceCard, action, context);
          if (zoneProt.protected) {
            this._logZoneRejection(p, pileZone, action, context.sourceCard, zoneProt);
            continue;
          }
        }

        eligiblePiles.push({
          id: `${p.sessionId}:${pileZone}`,
          label: pileLabel,
          ownerId: p.sessionId,
          zone: pileZone,
        });
      }

      const defaultPrompt = pileZone === ZONES.DECK
        ? (action === AST_ACTIONS.SHUFFLE
          ? "Select a target deck to shuffle"
          : "Select a target deck to discard from")
        : `Select a target ${pileLabelSuffix.toLowerCase()} to affect`;

      const requiresSelection = (isManual || eligiblePiles.length > 1) && eligiblePiles.length >= 1;

      return {
        targetType: "pile",
        selectingPlayerId,
        eligibleCardIds: [],
        eligiblePiles,
        requiresSelection,
        minTargets: eligiblePiles.length > 0 ? 1 : 0,
        maxTargets: 1,
        canCancel: Boolean(targetDef.can_cancel),
        promptText: targetDef.prompt_text || defaultPrompt,
      };
    }

    // 2. Evaluate Card-Targeting effects
    const isBand = action === AST_ACTIONS.BAND;
    const isAddToBattle = action === AST_ACTIONS.ADD_TO_BATTLE;
    const isPresent = action === AST_ACTIONS.PRESENT;
    const isChooseOpponent = action === AST_ACTIONS.CHOOSE_OPPONENT;
    const isBattleEntryTransfer = isBand || isAddToBattle || isPresent || isChooseOpponent;
    const effectiveScope = isBattleEntryTransfer && !hasExplicitScope
      ? [AST_SCOPES.HAND, AST_SCOPES.TERRITORY]
      : (action === AST_ACTIONS.ACTIVATE_ARTIFACT && !hasExplicitScope
        ? [AST_SCOPES.ARTIFACT_PILE, AST_SCOPES.HAND]
        : (hasExplicitScope ? scope : undefined));

    let effectivePlayersToScan = playersToScan;
    let selectedZoneOverride = null;
    const usesContext = ContextScopeHelper.usesContextScope(targetDef, context.previousSnapshot);
    const contextCardIds = usesContext ? ContextScopeHelper.resolveContextCardIds(targetDef, context) : [];
    const contextCardIdSet = contextCardIds.length > 0 ? new Set(contextCardIds) : null;
    const hasContextScopeOnly =
      ContextScopeHelper.hasContextScopeToken(scope) &&
      this._normalizeScopes(scope).every((s) => s === AST_SCOPES.CONTEXT_SCOPE);
    let allowSelectedOpponentDeck =
      targetDef.zone_owner === AST_ZONE_OWNERS.OPPONENT ||
      Boolean(contextCardIdSet) ||
      action === AST_ACTIONS.LOOK ||
      action === AST_ACTIONS.REVEAL;

    const isTwoStepChoice = !contextCardIdSet && this.isTwoStepPileSearch(targetDef, context);
    const isAutoAllZoneChoice = !contextCardIdSet && this.isEitherPrivateZoneAllChoice(targetDef, context);

    if (context.selectedPileId && typeof context.selectedPileId === "string") {
      const [selectedOwnerId, selectedZoneName] = context.selectedPileId.split(":");
      effectivePlayersToScan = playersToScan.filter((p) => p.sessionId === selectedOwnerId);
      if (selectedZoneName) {
        selectedZoneOverride = selectedZoneName;
      }
      allowSelectedOpponentDeck = true;
    } else if (isTwoStepChoice || isAutoAllZoneChoice) {
      const targetZones = this._resolveTargetZones(scope);
      const isRound1 =
        typeof room?.state?.round === "number" &&
        !MovementRules.reserveFirstRoundRule({
          fromZone: ZONES.RESERVE,
          toZone: ZONES.HAND,
          state: room?.state,
        }).valid;
      const eligiblePiles = [];

      for (const pileZone of targetZones) {
        const isRound1BlockedReserve =
          pileZone === ZONES.RESERVE &&
          Boolean(action) &&
          RESERVE_REMOVAL_ACTIONS.includes(action) &&
          isRound1;
        if (isRound1BlockedReserve) continue;

        const pileLabel = this._getPileDisplayLabel(pileZone);
        for (const p of playersToScan) {
          const cardsInPile = p[pileZone] || [];
          if (cardsInPile.length === 0) continue;
          if (!skipProtection && context.sourceCard) {
            const zoneProt = ProtectionService.explainZoneProtection(room, p, pileZone, context.sourceCard, action, context);
            if (zoneProt.protected) {
              this._logZoneRejection(p, pileZone, action, context.sourceCard, zoneProt);
              continue;
            }
          }
          const isSelf = p.sessionId === actingPlayer?.sessionId;
          eligiblePiles.push({
            id: `${p.sessionId}:${pileZone}`,
            label: isSelf ? `My ${pileLabel}` : `${p.name}'s ${pileLabel}`,
            ownerId: p.sessionId,
            zone: pileZone,
          });
        }
      }

      if (eligiblePiles.length > 1) {
        const defaultPromptForChoice = isAutoAllZoneChoice
          ? (targetZones.length > 1
            ? `Select a pile to ${action || "affect"}`
            : `Select a ${this._getPileDisplayLabel(targetZones[0])} to ${action || "affect"}`)
          : (targetZones.length > 1
            ? "Select a pile to search"
            : `Select a ${this._getPileDisplayLabel(targetZones[0])} to search`);
        return {
          targetType: "pile",
          targetZone: targetZones.length === 1 ? targetZones[0] : undefined,
          isPileTarget: false,
          isTwoStepPileChoice: isTwoStepChoice,
          isAutomaticAllZoneChoice: isAutoAllZoneChoice,
          hasSearchableNonEmptyPile: eligiblePiles.length > 0,
          selectingPlayerId,
          searchedPiles: [],
          blockedByRound1Reserve: false,
          canInspectOpponentReserve: false,
          eligibleCardIds: [],
          eligiblePiles,
          requiresSelection: true,
          minTargets: 1,
          maxTargets: 1,
          canCancel: Boolean(targetDef.can_cancel || context.isOptional),
          promptText: targetDef.prompt_text || defaultPromptForChoice,
        };
      }

      if (eligiblePiles.length === 1) {
        effectivePlayersToScan = playersToScan.filter((p) => p.sessionId === eligiblePiles[0].ownerId);
        selectedZoneOverride = eligiblePiles[0].zone;
        allowSelectedOpponentDeck = true;
      }
    }

    let defaultZoneNames = selectedZoneOverride
      ? [selectedZoneOverride]
      : this.resolveZonesForAction(effectiveScope, action, targetDef);
    if (contextCardIdSet && (hasContextScopeOnly || context.previousSnapshot?.createsContextScope)) {
      const contextZones = new Set();
      for (const cid of contextCardIds) {
        const ctxCard = room?.cardLookup?.get(cid);
        if (ctxCard?.zone) contextZones.add(ctxCard.zone);
      }
      if (contextZones.size > 0) {
        defaultZoneNames = Array.from(contextZones);
      }
    }
    const eligibleCardIds = [];
    const scannedCardsById = new Map();
    const searchedPiles = [];
    const nonEmptyInteractivePiles = [];
    let blockedByRound1Reserve = false;
    let canInspectOpponentReserve = false;
    let hasSearchableNonEmptyPile = false;

    for (const p of effectivePlayersToScan) {
      const isSelf = p.sessionId === actingPlayer.sessionId;
      let zoneNames = isBattleEntryTransfer
        ? defaultZoneNames.filter(
          (z) =>
            z !== ZONES.BATTLEFIELD &&
            (isSelf ||
              z !== ZONES.HAND ||
              ((isAddToBattle || isPresent || isChooseOpponent) &&
                hasExplicitScope &&
                targetDef.zone_owner === AST_ZONE_OWNERS.OPPONENT))
        )
        : defaultZoneNames;
      if (action === AST_ACTIONS.WITHDRAW && !selectedZoneOverride) {
        zoneNames = zoneNames.filter((z) => z !== ZONES.TERRITORY);
      }

      for (const zName of zoneNames) {
        // Concealed opponent draw deck is never scanned unless explicitly targeted via zone_owner: "opponent" or chosen in step 1
        if (zName === ZONES.DECK && !isSelf && !allowSelectedOpponentDeck) {
          continue;
        }

        if (!skipProtection && context.sourceCard) {
          const zoneProt = ProtectionService.explainZoneProtection(room, p, zName, context.sourceCard, action, context);
          if (zoneProt.protected) {
            this._logZoneRejection(p, zName, action, context.sourceCard, zoneProt);
            continue;
          }
        }

        const zoneCards = this.getLogicalZoneCards(room, p, zName);

        // Enforce Official REG Round 1 Reserve Rule during target pre-validation
        if (
          zName === ZONES.RESERVE &&
          action &&
          RESERVE_REMOVAL_ACTIONS.includes(action) &&
          typeof room?.state?.round === "number"
        ) {
          const reserveRule = MovementRules.reserveFirstRoundRule({
            fromZone: ZONES.RESERVE,
            toZone: ZONES.HAND,
            state: room?.state,
          });
          if (!reserveRule.valid) {
            blockedByRound1Reserve = true;
            if (!isSelf && zoneCards.length > 0) {
              canInspectOpponentReserve = true;
              const oppPileKey = `${p.sessionId}:${zName}`;
              if (!searchedPiles.includes(oppPileKey)) {
                searchedPiles.push(oppPileKey);
              }
            }
            continue;
          }
        }

        if (isManual && SEARCHABLE_PILE_ZONES.includes(zName)) {
          if (zoneCards.length > 0) {
            hasSearchableNonEmptyPile = true;
          }
          const pileKey = `${p.sessionId}:${zName}`;
          if (!searchedPiles.includes(pileKey)) {
            searchedPiles.push(pileKey);
          }
          if (
            zoneCards.length > 0 &&
            INTERACTIVE_PILE_ZONES.includes(zName) &&
            !nonEmptyInteractivePiles.includes(pileKey)
          ) {
            nonEmptyInteractivePiles.push(pileKey);
          }
        }

        for (const card of zoneCards) {
          if (contextCardIdSet && !contextCardIdSet.has(card.id)) continue;
          if (
            usesContext &&
            !contextCardIdSet &&
            (hasContextScopeOnly ||
              targetDef.selection_mode === AST_SELECTION_MODES.CHAINED_TARGET ||
              targetDef.selection_mode === AST_SELECTION_MODES.CONTEXT_REMAINDER)
          ) {
            continue;
          }
          if (action === AST_ACTIONS.WITHDRAW && card.zone === ZONES.TERRITORY) continue;
          if (action === AST_ACTIONS.RESERVE && card.zone === ZONES.RESERVE) continue;
          if (action === AST_ACTIONS.SET_ASIDE && this.isCardSetAside(card)) continue;
          if (action === AST_ACTIONS.SHUFFLE && card.zone === ZONES.DECK) continue;
          if (action === AST_ACTIONS.RESCUE) {
            if (card.zone === ZONES.LAND_OF_REDEMPTION || zName === ZONES.LAND_OF_REDEMPTION) continue;
            if (MovementRules.isLostSoul(card) && zName === ZONES.LAND_OF_BONDAGE && isSelf) continue;
          }
          if (
            action === AST_ACTIONS.CAPTURE &&
            card.zone === ZONES.LAND_OF_BONDAGE &&
            (card.controllerId || card.ownerId) === actingPlayer.sessionId
          ) {
            continue;
          }
          if (
            action === AST_ACTIONS.EXCHANGE &&
            ((context.previousSnapshot?.exchangePhase === "staged" &&
              context.previousSnapshot.stagedTargets?.some((t) => t.cardId === card.id)) ||
              (context.effect?.destination === AST_SCOPES.IN_PLAY &&
                targetDef.selection_mode !== AST_SELECTION_MODES.AUTOMATIC_SELF &&
                context.sourceCard &&
                card.id === context.sourceCard.id))
          ) {
            continue;
          }
          if (isBattleEntryTransfer) {
            // Cards already in the battle cannot be banded/added/presented into battle
            if (card.zone === ZONES.BATTLEFIELD || zName === ZONES.BATTLEFIELD) continue;
            if (room?.state?.battlefield?.some((bc) => bc.id === card.id)) continue;
            if (context.sourceCard && card.id === context.sourceCard.id) continue;

            const isCharCard = BattleCharacterClassifier.isHero(card) || BattleCharacterClassifier.isEvilCharacter(card);
            if (isCharCard) {
              if (!BattleEntryTracker.canUniqueCharacterEnterBattle(room?.state, card, { fromZone: zName }).valid) {
                continue;
              }
              if (!CombatRules.conditionGuardRule({ card, toZone: ZONES.BATTLEFIELD, state: room?.state }).valid) {
                continue;
              }
              const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
              if (!isArena && room?.state?.activePlayer) {
                const bfChars = (room?.state?.battlefield || []).filter(
                  (bc) => BattleCharacterClassifier.isHero(bc) || BattleCharacterClassifier.isEvilCharacter(bc)
                );
                const battleInProgress = Boolean(
                  room?.state?.battle?.rescueAttemptOccurred ||
                  room?.state?.battle?.blockOccurred ||
                  (room?.state?.battlefield || []).length > 0 ||
                  (room?.state?.effectChronicle?.items || []).length > 0 ||
                  room?.state?.effectChronicle?.isResolving
                );
                const allowEmptySideAddToBattle =
                  isAddToBattle && room?.state?.currentPhase === PHASES.BATTLE && battleInProgress;
                if (bfChars.length === 0 && !allowEmptySideAddToBattle) {
                  const entryControllerId =
                    isBand || isAddToBattle
                      ? actingPlayer?.sessionId
                      : (card.controllerId || p.sessionId);
                  if (entryControllerId && entryControllerId !== room.state.activePlayer) {
                    continue;
                  }
                }
              }
            }

            if (isBand) {
              const isChar = BattleCharacterClassifier.isHero(card) || BattleCharacterClassifier.isEvilCharacter(card);
              if (!isChar) continue;
              if (context.sourceCard) {
                let effectiveLeader = context.sourceCard;
                if (!BattleCharacterClassifier.isHero(effectiveLeader) && !BattleCharacterClassifier.isEvilCharacter(effectiveLeader)) {
                  effectiveLeader = (room?.state?.battlefield || []).find(
                    (bc) => bc.controllerId === actingPlayer.sessionId && (BattleCharacterClassifier.isHero(bc) || BattleCharacterClassifier.isEvilCharacter(bc))
                  ) || context.sourceCard;
                }
                const isHeroLeader = BattleCharacterClassifier.isHero(effectiveLeader);
                const isEvilLeader = BattleCharacterClassifier.isEvilCharacter(effectiveLeader);
                const cardAlign = (card.inGameAlignment || card.Alignment || "").toString().toLowerCase();
                if (isHeroLeader && !cardAlign.includes("good") && !BattleCharacterClassifier.isHero(card)) continue;
                if (isEvilLeader && !cardAlign.includes("evil") && !BattleCharacterClassifier.isEvilCharacter(card)) continue;
              }
            } else if (
              isAddToBattle &&
              !targetDef.alignment &&
              context.sourceCard &&
              (BattleCharacterClassifier.isHero(context.sourceCard) || BattleCharacterClassifier.isEvilCharacter(context.sourceCard)) &&
              (!targetType || ["character", "hero", "evil_character"].includes(String(targetType).toLowerCase()))
            ) {
              const isHeroSrc = BattleCharacterClassifier.isHero(context.sourceCard) && !BattleCharacterClassifier.isEvilCharacter(context.sourceCard);
              const isEvilSrc = BattleCharacterClassifier.isEvilCharacter(context.sourceCard) && !BattleCharacterClassifier.isHero(context.sourceCard);
              const cardAlign = (card.inGameAlignment || card.Alignment || "").toString().toLowerCase();
              if (isHeroSrc && !cardAlign.includes("good") && !BattleCharacterClassifier.isHero(card)) continue;
              if (isEvilSrc && !cardAlign.includes("evil") && !BattleCharacterClassifier.isEvilCharacter(card)) continue;
            }
          }
          if (action === AST_ACTIONS.PLAY) {
            const playDest = PlayLegalityHelper.resolvePlayDestination(card, context.effect, room, actingPlayer);
            const playDestPlayer = PlayLegalityHelper.resolveDestinationPlayer(room, actingPlayer, card, context.effect, playDest);
            if (!PlayLegalityHelper.validatePlayLegality(card, playDest, room, playDestPlayer, { fromZone: zName, sourceCard: context.sourceCard }).valid) {
              continue;
            }
          }
          const filterContext = {
            ...filterBaseContext,
            room,
            actingPlayer,
            candidateZone: zName,
            candidateOwnerId: p.sessionId,
            deferPoolStateFilters: true,
          };
          if (this.matchesFilter(card, targetDef, filterContext)) {
            eligibleCardIds.push(card.id);
            scannedCardsById.set(card.id, card);
          }
        }
      }
    }

    // REG lines 486-493: Targeting "next" or "last" card played scans cards played
    // in the current phase across all zones based on chronological play order.
    const stateFilters = Array.isArray(targetDef.state_filters)
      ? targetDef.state_filters.map((s) => String(s || "").toLowerCase().trim())
      : [];
    const wantsLastPlayed = stateFilters.includes("last_played");
    const wantsNextPlayed = stateFilters.includes("next_played");
    if (
      (wantsLastPlayed || wantsNextPlayed) &&
      Array.isArray(room?._phasePlayedCards) &&
      room._phasePlayedCards.length > 0
    ) {
      eligibleCardIds.length = 0;
      const allowedPlayerIds = new Set(effectivePlayersToScan.map((p) => p.sessionId));
      const orderedPhaseIds = wantsLastPlayed
        ? PhasePlayTracker.getLastPlayedIds(room, context.sourceCard?.id)
        : PhasePlayTracker.getNextPlayedIds(room, context.sourceCard?.id);
      for (const pidCardId of orderedPhaseIds) {
        const card = room?.cardLookup?.get(pidCardId);
        if (!card) continue;
        const ownerId = card.controllerId || card.ownerId || "";
        if (ownerId && !allowedPlayerIds.has(ownerId)) continue;
        if (
          this.matchesFilter(card, targetDef, {
            ...filterBaseContext,
            room,
            actingPlayer,
            candidateZone: card.zone,
            candidateOwnerId: ownerId,
            lastPlayedCardId: wantsLastPlayed ? card.id : undefined,
            nextPlayedCardId: wantsNextPlayed ? card.id : undefined,
          })
        ) {
          eligibleCardIds.push(card.id);
          break;
        }
      }
    }

    // Pool-level state filter: `lowest_toughness` retains only cards tied for the minimum effective toughness
    const wantsLowestToughness =
      stateFilters.includes("lowest_toughness") ||
      (Array.isArray(targetDef.any_of) &&
        targetDef.any_of.some((b) =>
          Array.isArray(b?.state_filters) &&
          b.state_filters.some((s) => String(s || "").toLowerCase().trim() === "lowest_toughness")
        ));
    if (wantsLowestToughness && eligibleCardIds.length > 1) {
      let minToughness = Infinity;
      const toughnessById = new Map();
      for (const cid of eligibleCardIds) {
        const card = scannedCardsById.get(cid) || room?.cardLookup?.get?.(cid);
        if (!card) continue;
        const t = StatFilterEvaluator.getCardStats(card).toughness;
        toughnessById.set(cid, t);
        if (t < minToughness) minToughness = t;
      }
      if (Number.isFinite(minToughness)) {
        const filtered = eligibleCardIds.filter((cid) => toughnessById.get(cid) === minToughness);
        eligibleCardIds.length = 0;
        eligibleCardIds.push(...filtered);
      }
    }

    const finalCountInfo = (!context.skipDynamicCount && initialCount.hasDynamic)
      ? parseTargetCount(targetDef, undefined, {
        room,
        player: actingPlayer,
        sourceCard: context.sourceCard,
        eligibleCount: eligibleCardIds.length,
        previousSnapshot: context.previousSnapshot,
        options: context.options,
      })
      : initialCount;
    const { isAll, isUnboundedOptional, hasCustomMin, hasCustomMax, hasDynamic, count } = finalCountInfo;

    const isControllerOwnSearch =
      action === AST_ACTIONS.SEARCH &&
      targetDef.selection_mode === AST_SELECTION_MODES.MANUAL_CONTROLLER;
    const isOptionalUpTo = hasCustomMin && targetDef.count.min_value === 0;
    let minTargets = hasCustomMin
      ? Math.min(targetDef.count.min_value, eligibleCardIds.length)
      : (isAll
        ? (isManual ? Math.min(1, eligibleCardIds.length) : eligibleCardIds.length)
        : Math.min(count, eligibleCardIds.length));
    if (isControllerOwnSearch) {
      minTargets = 0;
    }
    const maxTargets = hasCustomMax
      ? Math.min(targetDef.count.max_value, eligibleCardIds.length)
      : (isAll
        ? eligibleCardIds.length
        : (isOptionalUpTo && hasDynamic ? Math.min(count, eligibleCardIds.length) : count));
    const isWholeZoneVisibility =
      (action === AST_ACTIONS.LOOK || action === AST_ACTIONS.REVEAL) &&
      !targetDef.count &&
      (!targetType || String(targetType).toLowerCase() === "card") &&
      !targetDef.alignment &&
      (!targetDef.brigades || targetDef.brigades.length === 0) &&
      (!targetDef.classes || targetDef.classes.length === 0) &&
      (!targetDef.identifiers || targetDef.identifiers.length === 0) &&
      (!targetDef.card_titles || targetDef.card_titles.length === 0) &&
      (!targetDef.stat_filters || targetDef.stat_filters.length === 0) &&
      (!targetDef.state_filters || targetDef.state_filters.length === 0) &&
      defaultZoneNames.length > 0 &&
      defaultZoneNames.every((z) => [ZONES.HAND, ZONES.RESERVE, ZONES.DISCARD, ZONES.BANISH].includes(z));
    const requiresSelection = isWholeZoneVisibility
      ? false
      : ((isManual && (eligibleCardIds.length > 0 || isOptionalUpTo)) || (isBattleEntryTransfer && isAll && eligibleCardIds.length > 1));

    let defaultPrompt;
    if (isOptionalUpTo) {
      if (hasCustomMax) {
        defaultPrompt = `Select up to ${targetDef.count.max_value} card(s) to target`;
      } else if (isUnboundedOptional) {
        defaultPrompt = "Select any number of card(s) to target";
      } else if (hasDynamic) {
        defaultPrompt = `Select up to ${count} card(s) to target`;
      } else {
        defaultPrompt = "Select card(s) to target";
      }
    } else {
      defaultPrompt = isAll ? "Select card(s) to target" : `Select ${count} card(s) to target`;
    }

    const normScopes = this._normalizeScopes(effectiveScope);
    const PILE_SCOPES = [
      "deck",
      "discard_pile",
      "discard",
      "reserve_pile",
      "reserve",
      "banish_pile",
      "banish",
      "artifact_pile",
      "artifact",
    ];
    const CONTEXT_MODAL_ZONES = [
      ZONES.DECK,
      ZONES.DISCARD,
      ZONES.RESERVE,
      ZONES.BANISH,
      ZONES.ARTIFACT,
      ZONES.HAND,
    ];
    const isContextPileTarget = Boolean(
      contextCardIdSet &&
      defaultZoneNames.length > 0 &&
      defaultZoneNames.every((z) => CONTEXT_MODAL_ZONES.includes(z))
    );
    const isPileTarget =
      isContextPileTarget ||
      (normScopes.length > 0 && normScopes.every((s) => PILE_SCOPES.includes(s)));
    const revealOpponentHand = this.shouldRevealOpponentHand(targetDef, {
      actingPlayer,
      selectingPlayerId,
      defaultZoneNames,
      actionType: action,
    });
    let canVerifyEmptyOpponentHand = false;
    let opponentHandOwnerId = "";
    if (
      revealOpponentHand &&
      eligibleCardIds.length === 0 &&
      action !== AST_ACTIONS.LOOK &&
      action !== AST_ACTIONS.REVEAL &&
      action !== "condition_check"
    ) {
      for (const p of effectivePlayersToScan) {
        if (!p || p.sessionId === actingPlayer?.sessionId) continue;
        const oppHandCards = Array.from(this.getLogicalZoneCards(room, p, ZONES.HAND) || []);
        if (oppHandCards.length === 0) continue;
        if (!skipProtection && context.sourceCard) {
          const zoneProtAction = ProtectionService.explainZoneProtection(
            room,
            p,
            ZONES.HAND,
            context.sourceCard,
            action,
            context
          );
          if (zoneProtAction.protected) continue;
          const zoneProtReveal = ProtectionService.explainZoneProtection(
            room,
            p,
            ZONES.HAND,
            context.sourceCard,
            AST_ACTIONS.REVEAL,
            context
          );
          if (zoneProtReveal.protected) continue;
        }
        canVerifyEmptyOpponentHand = true;
        opponentHandOwnerId = p.sessionId;
        break;
      }
    }
    let targetZone = undefined;
    if (isPileTarget) {
      if (defaultZoneNames.length === 1) {
        targetZone = defaultZoneNames[0];
      } else if (eligibleCardIds.length > 0) {
        const firstCard = room?.cardLookup?.get(eligibleCardIds[0]);
        targetZone = firstCard?.zone || defaultZoneNames[0];
      } else {
        targetZone = defaultZoneNames[0];
      }
    } else if (defaultZoneNames.length === 1) {
      targetZone = defaultZoneNames[0];
    }

    return {
      targetType: "card",
      targetZone,
      isPileTarget,
      revealOpponentHand,
      canVerifyEmptyOpponentHand,
      opponentHandOwnerId,
      contextCardIds: contextCardIdSet ? contextCardIds : undefined,
      hasSearchableNonEmptyPile,
      selectingPlayerId,
      searchedPiles:
        isPileTarget || (canInspectOpponentReserve && eligibleCardIds.length === 0)
          ? searchedPiles
          : nonEmptyInteractivePiles,
      blockedByRound1Reserve,
      canInspectOpponentReserve,
      eligibleCardIds,
      eligiblePiles: [],
      requiresSelection,
      minTargets,
      maxTargets,
      canCancel: Boolean(targetDef.can_cancel || isOptionalUpTo || isControllerOwnSearch || context.isOptional),
      promptText: targetDef.prompt_text || defaultPrompt,
    };
  }

  /**
   * Returns true when selecting a card non-randomly from the opponent's hand requires
   * revealing that hand face-up to the acting controller (REG Reveal).
   *
   * @param {object} [targetDef={}] AST target selector definition.
   * @param {object} [context={}] Resolution context (`actingPlayer`, `selectingPlayerId`, `defaultZoneNames`).
   * @returns {boolean} True when opponent hand cards must be sent face-up in the selection dialog.
   */
  static shouldRevealOpponentHand(targetDef = {}, context = {}) {
    if (!targetDef || typeof targetDef !== "object") return false;
    const mode = String(targetDef.selection_mode || "").toLowerCase().trim();
    if (mode === AST_SELECTION_MODES.RANDOM || mode === AST_SELECTION_MODES.MANUAL_OPPONENT) {
      return false;
    }
    const zoneOwner = String(targetDef.zone_owner || "").toLowerCase().trim();
    if (zoneOwner !== AST_ZONE_OWNERS.OPPONENT) return false;

    const actingId = context.actingPlayer?.sessionId || "";
    if (context.selectingPlayerId && actingId && context.selectingPlayerId !== actingId) {
      return false;
    }

    const zones = Array.isArray(context.defaultZoneNames) && context.defaultZoneNames.length > 0
      ? context.defaultZoneNames
      : this._resolveTargetZones(targetDef.scope);
    return zones.includes(ZONES.HAND);
  }

  /**
   * Validates client-submitted target choices against evaluated eligible targets.
   *
   * @param {object} selection Client payload.
   * @param {object} eligible Result of resolveEligibleTargets.
   * @returns {{ valid: boolean, reason?: string }} Validation result.
   */
  static validateSelection(selection, eligible) {
    if (!selection || !eligible) return { valid: false, reason: "MISSING_PAYLOAD" };
    if (eligible.targetType === "pile") {
      const chosenPile = selection.selectedPileId;
      if (!chosenPile) return { valid: false, reason: "MISSING_PILE_ID" };
      return eligible.eligiblePiles.some((p) => p.id === chosenPile)
        ? { valid: true }
        : { valid: false, reason: "INVALID_PILE_TARGET" };
    }
    const chosenIds = Array.isArray(selection.selectedCardIds) ? selection.selectedCardIds : [];
    if (new Set(chosenIds).size !== chosenIds.length) {
      return { valid: false, reason: "DUPLICATE_TARGET_ID" };
    }
    if (chosenIds.length < eligible.minTargets || chosenIds.length > eligible.maxTargets) {
      return { valid: false, reason: "INVALID_TARGET_COUNT" };
    }
    for (const cardId of chosenIds) {
      if (!eligible.eligibleCardIds.includes(cardId)) {
        return { valid: false, reason: `CARD_NOT_ELIGIBLE: ${cardId}` };
      }
    }
    return { valid: true };
  }

  /**
   * Checks whether a card matches specific AST filter criteria.
   *
   * @param {object} card Card instance.
   * @param {object} [targetDef={}] AST filter definition.
   * @param {object} [context={}] Additional context.
   * @returns {boolean} True if card qualifies.
   */
  /**
   * Evaluates a TargetSelector `testament` ("OT" / "NT") constraint against a card.
   *
   * @param {object} card Candidate card instance.
   * @param {string} [reqTestament] Required testament token.
   * @returns {boolean} True if testament filter passes or is unspecified.
   */
  static _matchesTestament(card, reqTestament) {
    if (!reqTestament) return true;
    const normalizedReq = String(reqTestament).trim().toUpperCase();
    let cardTestament = card.Testament || "";
    let ordirList = card.ORDIR;
    if (!cardTestament && card.templateId) {
      try {
        const { CardRepository } = require("../../../shared/CardRepository");
        const dbCard = CardRepository.getById(card.templateId) || CardRepository.get(card.templateId);
        if (dbCard) {
          cardTestament = dbCard.Testament || "";
          if (!ordirList || ordirList.length === 0) ordirList = dbCard.ORDIR;
        }
      } catch (_e) { }
    }
    const cardTestStr = String(cardTestament).toUpperCase();
    const matchesDirect = cardTestStr !== "UNKNOWN" && cardTestStr.includes(normalizedReq);
    const ordirStr = Array.isArray(ordirList) ? ordirList.join(" ").toUpperCase() : "";
    const matchesOrdir = ordirStr.includes(`${normalizedReq} CARD`) ||
      ordirStr.includes(`${normalizedReq} CHARACTER`) ||
      ordirStr.includes(`${normalizedReq} HERO`) ||
      ordirStr.includes(`${normalizedReq} EVIL CHARACTER`) ||
      ordirStr.includes(`${normalizedReq} ENHANCEMENT`) ||
      new RegExp(`(^|[^a-zA-Z0-9])${normalizedReq}([^a-zA-Z0-9]|$)`, "i").test(ordirStr);
    return matchesDirect || matchesOrdir;
  }

  /**
   * Evaluates unambiguous typed and relational constraints (`testament`, `gender`,
   * `is_generic`, `is_human`, `is_cloud`, `is_meek`, `is_star`, `is_gospel`, `classes`,
   * `stat_filters`, `state_filters`, `relative_filters`, `used_by`, ability meta filters).
   * Shared by the main filter path and the `target_card_ids` fast-path.
   *
   * @param {object} card Candidate card instance.
   * @param {object} targetDef AST target definition.
   * @param {object} [context={}] Filter context.
   * @param {object} [options={}] Evaluation options.
   * @returns {boolean} True if all specified structured constraints match.
   */
  static _matchesStructuredConstraints(card, targetDef, context = {}, { includeTestament = true } = {}) {
    if (includeTestament && targetDef.testament) {
      if (!this._matchesTestament(card, targetDef.testament)) return false;
    }
    if (targetDef.gender) {
      if (!GenderEvaluator.matchesGender(card, targetDef.gender, { targetDef })) return false;
    }
    if (typeof targetDef.is_generic === "boolean") {
      if (!SideAttributeEvaluator.matchesIsGeneric(card, targetDef.is_generic, { targetDef })) return false;
    }
    if (typeof targetDef.is_human === "boolean") {
      if (!SideAttributeEvaluator.matchesIsHuman(card, targetDef.is_human, { targetDef })) return false;
    }
    if (typeof targetDef.is_cloud === "boolean") {
      if (!SideAttributeEvaluator.matchesIsCloud(card, targetDef.is_cloud, { targetDef })) return false;
    }
    if (typeof targetDef.is_meek === "boolean") {
      if (!SideAttributeEvaluator.matchesIsMeek(card, targetDef.is_meek, { targetDef })) return false;
    }
    if (typeof targetDef.is_star === "boolean") {
      if (!SideAttributeEvaluator.matchesIsStar(card, targetDef.is_star, { targetDef })) return false;
    }
    if (typeof targetDef.is_gospel === "boolean") {
      if (!SideAttributeEvaluator.matchesIsGospel(card, targetDef.is_gospel, { targetDef })) return false;
    }
    if (typeof targetDef.is_dual_icon === "boolean") {
      if (!SideAttributeEvaluator.matchesIsDualIcon(card, targetDef.is_dual_icon)) return false;
    }
    if (Array.isArray(targetDef.ability_text_contains) && targetDef.ability_text_contains.length > 0) {
      if (!SideAttributeEvaluator.matchesAbilityTextContains(card, targetDef.ability_text_contains, { ...context, targetDef })) return false;
    }
    if (Array.isArray(targetDef.classes) && targetDef.classes.length > 0) {
      if (!SideAttributeEvaluator.matchesClasses(card, targetDef.classes, { targetDef })) return false;
    }
    if (Array.isArray(targetDef.stat_filters) && targetDef.stat_filters.length > 0) {
      if (!StatFilterEvaluator.matchesStatFilters(card, targetDef.stat_filters, context)) return false;
    }
    if (Array.isArray(targetDef.state_filters) && targetDef.state_filters.length > 0) {
      if (!StateFilterEvaluator.matchesStateFilters(card, targetDef.state_filters, { ...context, targetDef })) return false;
    }
    if (Array.isArray(targetDef.relative_filters) && targetDef.relative_filters.length > 0) {
      if (!RelativeFilterEvaluator.matchesRelativeFilters(card, targetDef.relative_filters, context)) return false;
    }
    if (targetDef.used_by !== undefined && targetDef.used_by !== null) {
      if (!this._matchesUsedBy(card, targetDef.used_by, context)) return false;
    }
    if (!this._matchesAbilityMetaFilters(card, targetDef, context)) {
      return false;
    }
    return true;
  }

  /** @private */
  static _matchesUsedBy(card, usedBy, context = {}) {
    if (!usedBy) return true;
    const actingId = context.actingPlayer?.sessionId || context.sourceCard?.controllerId || context.sourceCard?.ownerId || "";
    const cardCtrl = card.controllerId || card.ownerId || "";
    if (usedBy === "self") {
      if (!context.sourceCard) return false;
      if (card.attachedTo && card.attachedTo === context.sourceCard.id) return true;
      if (
        card.zone === ZONES.BATTLEFIELD &&
        !card.attachedTo &&
        cardCtrl === (context.sourceCard.controllerId || context.sourceCard.ownerId) &&
        context.actorCard?.id === context.sourceCard.id
      ) {
        return true;
      }
      const usingChars = ProtectionService._resolveUsingCharacters(card, {
        room: context.room,
        actorCard: context.actorCard,
      });
      return usingChars.some((ch) => ch?.id === context.sourceCard.id);
    }
    if (usedBy === "controller") {
      return Boolean(actingId && cardCtrl && actingId === cardCtrl);
    }
    if (usedBy === "opponent") {
      return Boolean(actingId && cardCtrl && actingId !== cardCtrl);
    }
    if (typeof usedBy === "object") {
      if (card.attachedTo && context.room?.cardLookup) {
        const holder = context.room.cardLookup.get(card.attachedTo);
        if (holder) {
          return this.matchesFilter(holder, usedBy, { ...context, candidateZone: holder.zone, candidateOwnerId: holder.controllerId || holder.ownerId });
        }
      }
      if (context.actorCard) {
        return this.matchesFilter(context.actorCard, usedBy, context);
      }
      const bf = context.room?.state?.battlefield;
      if ((card.zone === ZONES.BATTLEFIELD || context.candidateZone === ZONES.BATTLEFIELD) && bf && typeof bf.some === "function") {
        return Array.from(bf).some(
          (bc) => bc && (bc.controllerId || bc.ownerId) === cardCtrl && bc.id !== card.id &&
            this.matchesFilter(bc, usedBy, { ...context, candidateZone: ZONES.BATTLEFIELD, candidateOwnerId: bc.controllerId || bc.ownerId })
        );
      }
      return false;
    }
    return true;
  }

  /** @private */
  static _matchesAbilityMetaFilters(card, targetDef, context = {}) {
    const reqActions = Array.isArray(targetDef.ability_target_actions)
      ? targetDef.ability_target_actions.map((a) => String(a || "").toLowerCase().trim()).filter(Boolean)
      : [];
    const exActions = Array.isArray(targetDef.exclude_ability_actions)
      ? targetDef.exclude_ability_actions.map((a) => String(a || "").toLowerCase().trim()).filter(Boolean)
      : [];
    const targetsAbilities = Boolean(targetDef.targets_abilities);

    if (!targetsAbilities && reqActions.length === 0 && exActions.length === 0) {
      return true;
    }

    const { AbilityLookup } = require("./AbilityLookup");
    const templateId = card.templateId;
    const logic = templateId ? AbilityLookup.getCardLogic(templateId) : null;
    const actions = [];
    let hasAnyAbility = false;

    if (context?.triggerSourceAbility && typeof context.triggerSourceAbility === "object") {
      hasAnyAbility = true;
      for (const eff of context.triggerSourceAbility.effects || []) {
        const act = String(eff?.action || "").toLowerCase().trim();
        if (!act) continue;
        actions.push(act);
        if (act === AST_ACTIONS.MODIFY_STATS) {
          const s = eff.strength_mod;
          const t = eff.toughness_mod;
          const isPos = (typeof s === "number" && s > 0) || (typeof t === "number" && t > 0) || (s?.dynamic?.multiplier > 0) || (t?.dynamic?.multiplier > 0);
          const isNeg = (typeof s === "number" && s < 0) || (typeof t === "number" && t < 0) || (s?.dynamic?.multiplier < 0) || (t?.dynamic?.multiplier < 0);
          if (isPos) actions.push("increase");
          if (isNeg) actions.push("decrease");
        }
      }
    } else if (logic?.sides) {
      const isInPlay = card.zone === ZONES.BATTLEFIELD || card.zone === ZONES.TERRITORY;
      const abilities = isInPlay
        ? AbilityLookup.resolveAbilities(templateId, {
          card,
          inGameType: card.inGameType,
          inGameAlignment: card.inGameAlignment,
          includePassiveModifiers: true,
        })
        : Object.values(logic.sides).flatMap((s) => (Array.isArray(s?.abilities) ? s.abilities : []));
      hasAnyAbility = abilities.length > 0;
      for (const ab of abilities) {
        for (const eff of ab?.effects || []) {
          const act = String(eff?.action || "").toLowerCase().trim();
          if (!act) continue;
          actions.push(act);
          if (act === AST_ACTIONS.MODIFY_STATS) {
            const s = eff.strength_mod;
            const t = eff.toughness_mod;
            const isPos = (typeof s === "number" && s > 0) || (typeof t === "number" && t > 0) || (s?.dynamic?.multiplier > 0) || (t?.dynamic?.multiplier > 0);
            const isNeg = (typeof s === "number" && s < 0) || (typeof t === "number" && t < 0) || (s?.dynamic?.multiplier < 0) || (t?.dynamic?.multiplier < 0);
            if (isPos) actions.push("increase");
            if (isNeg) actions.push("decrease");
          }
        }
      }
    } else {
      const sa = String(card.SpecialAbility || card.specialAbility || "").toLowerCase();
      hasAnyAbility = sa.trim().length > 0;
      for (const kw of [...reqActions, ...exActions]) {
        if (kw && sa.includes(kw)) actions.push(kw);
      }
    }

    // Supplement with active/completed current-phase ledger actions for cards without static AST entries
    if (context?.room) {
      const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../services/AbilityExecutionLedger");
      const ledgerRecs = AbilityExecutionLedger.queryEntries(context.room, {
        cardId: card.id,
        statuses: [EXECUTION_STATUS.ACTIVE, EXECUTION_STATUS.COMPLETED],
      });
      if (ledgerRecs.length > 0) {
        hasAnyAbility = true;
        for (const rec of ledgerRecs) {
          for (const st of rec.steps || []) {
            if (st?.reverted) continue;
            const act = String(st?.action || st?.snapshot?.action || "").toLowerCase().trim();
            if (!act) continue;
            actions.push(act);
            if (act === AST_ACTIONS.MODIFY_STATS) {
              for (const m of st.snapshot?.modifications || []) {
                if ((m.strengthDelta || 0) > 0 || (m.toughnessDelta || 0) > 0) actions.push("increase");
                if ((m.strengthDelta || 0) < 0 || (m.toughnessDelta || 0) < 0) actions.push("decrease");
              }
            }
          }
        }
      }
    }

    if (reqActions.length > 0) {
      return actions.some((a) => reqActions.includes(a) && !exActions.includes(a));
    }
    if (exActions.length > 0) {
      return actions.some((a) => !exActions.includes(a));
    }
    return hasAnyAbility;
  }

  /**
   * Returns true when a card-search target requires picking a specific pile first:
   * either a single pile zone with zone_owner: "either" (whose pile?) or an unexpanded
   * multi-pile manual_controller search spanning distinct searchable piles (which pile?).
   *
   * @param {object} [targetDef={}] AST target definition.
   * @param {object} [context={}] Resolution context.
   * @returns {boolean} True when two-step pile selection applies.
   */
  static isTwoStepPileSearch(targetDef = {}, context = {}) {
    if (!targetDef) return false;
    if (targetDef.selection_mode !== AST_SELECTION_MODES.MANUAL_CONTROLLER) return false;
    const scope = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY)
      : (targetDef.scope || AST_SCOPES.IN_PLAY);
    const targetType = targetDef.target_type || "";
    if (this._isPileTargeting(scope, targetType, targetDef, context)) return false;
    const zones = this._resolveTargetZones(scope);
    if (targetDef.zone_owner === AST_ZONE_OWNERS.EITHER) {
      return zones.length >= 1 && zones.every((z) => SEARCHABLE_PILE_ZONES.includes(z));
    }
    return zones.length > 1 && zones.every((z) => SEARCHABLE_PILE_ZONES.includes(z));
  }

  /**
   * Returns true when an automatic card-filter effect (`automatic_all`, `automatic_next`,
   * or `automatic_last`) targets an indeterminate player's private/hidden zone
   * (`zone_owner: "either"`, e.g. `deck`, `hand`, `reserve_pile`), requiring a single-step
   * zone-owner choice so only ONE chosen player's zone is affected (REG lines 482-484).
   *
   * @param {object} [targetDef={}] AST target definition.
   * @param {object} [context={}] Resolution context.
   * @returns {boolean} True when single-owner zone selection applies.
   */
  static isEitherPrivateZoneAllChoice(targetDef = {}, context = {}) {
    if (!targetDef) return false;
    if (!EITHER_PRIVATE_CHOICE_MODES.includes(targetDef.selection_mode)) return false;
    const hasAnyOf = Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0;
    const effectiveZoneOwner = hasAnyOf
      ? SelectorComposer.resolveScanZoneOwner(targetDef)
      : targetDef.zone_owner;
    if (effectiveZoneOwner !== AST_ZONE_OWNERS.EITHER) return false;
    const scope = hasAnyOf
      ? SelectorComposer.collectEffectiveScopes(targetDef, AST_SCOPES.IN_PLAY)
      : (targetDef.scope || AST_SCOPES.IN_PLAY);
    const targetType = targetDef.target_type || "";
    const action = context.actionType || context.action || targetDef.action;
    if (action === AST_ACTIONS.SHUFFLE && this._isPileTargeting(scope, targetType, targetDef, context)) {
      return false;
    }
    const zones = this._resolveTargetZones(scope);
    return zones.length >= 1 && zones.every((z) => EITHER_PRIVATE_CHOICE_ZONES.includes(z));
  }

  /**
   * Maps a pile zone constant to a human-readable pile label.
   *
   * @private
   * @param {string} zone Zone constant from ZONES.
   * @returns {string} Display label.
   */
  static _getPileDisplayLabel(zone) {
    switch (zone) {
      case ZONES.RESERVE: return "Reserve";
      case ZONES.DECK: return "Deck";
      case ZONES.DISCARD: return "Discard Pile";
      case ZONES.BANISH: return "Banish Zone";
      case ZONES.ARTIFACT: return "Artifact Pile";
      case ZONES.HAND: return "Hand";
      default: return "Pile";
    }
  }

  /**
   * Evaluates card_titles matching including ORDIR/metadata fallback for category titles.
   *
   * @private
   * @param {object} card Candidate card instance.
   * @param {string[]} cardTitles Target card_titles list.
   * @returns {boolean} True if any title matches.
   */
  static _matchesCardTitles(card, cardTitles) {
    const cardName = String(card.Name || card.card_name || "").toLowerCase();
    const cleanCardName = cardName.replace(/\s*(?:\([^)]*\)|\[[^\]]*\])\s*$/g, "").trim();
    return cardTitles.some((t) => {
      const titleLower = String(t).toLowerCase().trim();
      if (!titleLower) return false;
      if (cardName && (cardName.includes(titleLower) || (cleanCardName.length >= 3 && titleLower === cleanCardName))) {
        return true;
      }
      let ordirList = card.ORDIR;
      let cardIdent = card.Identifier;
      if ((!ordirList || ordirList.length === 0) && card.templateId) {
        try {
          const { CardRepository } = require("../../../shared/CardRepository");
          const dbCard = CardRepository.getById(card.templateId) || CardRepository.get(card.templateId);
          if (dbCard) {
            if (!ordirList || ordirList.length === 0) ordirList = dbCard.ORDIR;
            if (!cardIdent) cardIdent = dbCard.Identifier;
          }
        } catch (_e) { }
      }
      const ordirStr = (Array.isArray(ordirList) ? ordirList.join(" ") : "").toLowerCase();
      const identStr = String(cardIdent || "").toLowerCase();
      const classStr = String(card.Class || "").toLowerCase();
      const combinedMeta = `${cardName} ${ordirStr} ${identStr} ${classStr}`;
      const tokens = titleLower.split(/\s+/).filter(Boolean);
      return tokens.length > 0 && tokens.every((token) => {
        const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(^|[^a-zA-Z0-9])${esc}([^a-zA-Z0-9]|$)`, "i").test(combinedMeta);
      });
    });
  }

  /** @private */
  static _matchesBranchLocation(card, rawBranch, mergedBranch, context = {}) {
    const rawHasScope = Boolean(
      (Array.isArray(rawBranch?.scope) && rawBranch.scope.length > 0) ||
      (typeof rawBranch?.scope === "string" && rawBranch.scope.trim())
    );
    const branchAction = context.actionType || mergedBranch.action || "";
    if (context.candidateZone) {
      const allowedZones = this.resolveZonesForAction(mergedBranch.scope, branchAction, mergedBranch);
      if (!allowedZones.includes(context.candidateZone)) return false;
    } else if (rawHasScope && card.zone) {
      const allowedZones = this.resolveZonesForAction(mergedBranch.scope, branchAction, mergedBranch);
      if (!allowedZones.includes(card.zone)) return false;
    }

    const branchOwner = String(mergedBranch.zone_owner || "").toLowerCase().trim();
    const actingId = context.actingPlayer?.sessionId || context.sourceCard?.controllerId || context.sourceCard?.ownerId || "";
    const candidateOwner = context.candidateOwnerId || card.controllerId || card.ownerId || "";
    if (branchOwner && actingId && candidateOwner) {
      if (branchOwner === AST_ZONE_OWNERS.CONTROLLER && candidateOwner !== actingId) return false;
      if (branchOwner === AST_ZONE_OWNERS.OPPONENT && candidateOwner === actingId) return false;
    }
    return true;
  }

  static _hasRegardlessModifier(context = {}) {
    if (
      Array.isArray(context.ability?.modifiers) &&
      context.ability.modifiers.some((m) => m?.modifier_type === "regardless")
    ) {
      return true;
    }
    const sourceCard = context.sourceCard || context.card;
    if (
      Array.isArray(sourceCard?._grantedModifiers) &&
      sourceCard._grantedModifiers.some(
        (gm) =>
          gm?.modifierType === "regardless" &&
          (typeof gm.isConditionMet !== "function" || gm.isConditionMet(context.room))
      )
    ) {
      return true;
    }
    if (sourceCard?.templateId) {
      const { AbilityLookup } = require("./AbilityLookup");
      return AbilityLookup.isSideProtectedFrom(sourceCard.templateId, "regardless", {
        room: context.room,
        card: sourceCard,
        abilityId: context.ability?.ability_id,
      });
    }
    return false;
  }

  static matchesFilter(card, targetDef = {}, context = {}) {
    if (!card) return false;
    const action = context.actionType || context.action || targetDef.action;
    const actingPlayerId = context.actingPlayer?.sessionId || context.player?.sessionId || "";
    if (
      action &&
      action !== "condition_check" &&
      action !== AST_ACTIONS.RESTRICT &&
      context.room &&
      actingPlayerId
    ) {
      const { RestrictService } = require("../services/RestrictService");
      const restrictRes = RestrictService.checkRestriction(context.room, {
        action,
        playerId: actingPlayerId,
        card,
        fromZone: context.candidateZone || card.zone,
        skipCountCheck: true,
      });
      if (restrictRes.restricted) {
        return false;
      }
    }
    const effectiveSkipProtection = Boolean(
      context.skipProtection ||
      this._hasRegardlessModifier(context) ||
      action === "condition_check"
    );
    const effectiveContext = effectiveSkipProtection && !context.skipProtection
      ? { ...context, skipProtection: true }
      : context;

    if (
      targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF &&
      context.sourceCard &&
      card.id !== context.sourceCard.id
    ) {
      const rawSelfType = String(targetDef.target_type || "").toLowerCase().trim();
      const isConditionIncompatibleSelfType = Boolean(
        (context.actionType === "condition_check" || context.isTriggerParticipantCheck) &&
        rawSelfType &&
        !["self", "this card", "card", "any", "all"].includes(rawSelfType) &&
        !SpecialTargetingRules.matchesSelfTarget(context.sourceCard, { target_type: targetDef.target_type })
      );
      if (!isConditionIncompatibleSelfType) {
        return false;
      }
    }

    if (targetDef.exclude_self === true && context.sourceCard && card.id === context.sourceCard.id) {
      return false;
    }

    if (targetDef.exclude && typeof targetDef.exclude === "object") {
      const parentTargetDef = { ...targetDef, exclude: undefined, state_filters: [] };
      if (
        this._matchesBranchLocation(card, targetDef.exclude, targetDef.exclude, effectiveContext) &&
        this.matchesFilter(card, targetDef.exclude, {
          ...effectiveContext,
          skipProtection: true,
          candidateZone: undefined,
          candidateOwnerId: undefined,
          parentTargetDef,
        })
      ) {
        return false;
      }
    }

    if (Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0) {
      const matchedAny = targetDef.any_of.some((rawBranch) => {
        const mergedBranch = SelectorComposer.mergeBranch(targetDef, rawBranch);
        if (!this._matchesBranchLocation(card, rawBranch, mergedBranch, effectiveContext)) {
          return false;
        }
        return this.matchesFilter(card, mergedBranch, { ...effectiveContext, skipProtection: true });
      });
      if (!matchedAny) return false;

      if (this._isCardOrZoneProtected(card, targetDef, effectiveContext)) {
        return false;
      }
      return true;
    }

    return this._matchesSingleSelector(card, targetDef, effectiveContext);
  }

  /** @private */
  static _matchesSingleSelector(card, targetDef = {}, context = {}) {
    const act = context.actionType || targetDef.action || "";

    // 0. Face-down cards cannot be targeted even by named card IDs unless explicitly specified (REG 510-511)
    if (
      SpecialTargetingRules.isFaceDownBoardCard(card) &&
      !SpecialTargetingRules.passesSpecialInstantTargetGuards(card, targetDef, context)
    ) {
      this._logTargetRejection(card, "face_down", "card is face-down", context);
      return false;
    }

    // 1. Fast-Path: Explicit target_card_ids filter (O(1))
    if (Array.isArray(targetDef.target_card_ids) && targetDef.target_card_ids.length > 0) {
      const cardId = String(card.templateId || card.id || "");
      if (targetDef.target_card_ids.some((id) => String(id) === cardId)) {
        if (!this._matchesStructuredConstraints(card, targetDef, context)) {
          this._logTargetRejection(card, "structured_constraints", "failed structured constraints on target_card_ids", context);
          return false;
        }
        if (this._isCardOrZoneProtected(card, targetDef, context)) {
          return false;
        }
        return true;
      }
      const hasCardTitlesFallback =
        !card.templateId &&
        Array.isArray(targetDef.card_titles) &&
        targetDef.card_titles.length > 0;
      if (!hasCardTitlesFallback) {
        this._logTargetRejection(card, "target_card_ids", `templateId=${cardId}`, context);
        return false;
      }
    }

    // 1b. REG lines 505-513: Special rules for Lost Souls, Captured Characters, and Face-Down Cards
    const guardContext = act === AST_ACTIONS.NEGATE
      ? { ...context, cardHasAbility: this._cardHasAbility(card, context.room) }
      : context;
    if (!SpecialTargetingRules.passesSpecialInstantTargetGuards(card, targetDef, guardContext)) {
      this._logTargetRejection(card, "special_instant_guard", "blocked by Lost Soul / Captured / Face-Down guard", context);
      return false;
    }

    // 2. Check alignment filter (including cardHierarchy.type_is_a: Covenant IS-A GE, Curse IS-A EE)
    if (targetDef.alignment) {
      const isInPlayCard = IN_PLAY_SURFACE_ZONES.has(card.zone);
      const cardAlign = this.resolveActiveInPlayAlignment(card);
      const activeTypeForAlign =
        (isInPlayCard && card.inGameType)
          ? card.inGameType
          : (card.Type || SideAttributeEvaluator.lookupDbCard(card)?.Type || "");
      const impliedByHierarchy = matchesEnhancementAlignmentViaHierarchy(
        activeTypeForAlign,
        targetDef.target_type,
        targetDef.alignment
      );
      const sideAlignMatch =
        !isInPlayCard &&
        Array.isArray(card.sides) &&
        card.sides.length > 1 &&
        card.sides.some((s) => {
          const sAlign = String(s?.Alignment || "").toLowerCase();
          return (
            sAlign.includes(targetDef.alignment.toLowerCase()) ||
            matchesEnhancementAlignmentViaHierarchy(s?.Type || "", targetDef.target_type, targetDef.alignment)
          );
        });
      const isCityGoodFortressMatch =
        targetDef.alignment.toLowerCase() === "good" &&
        String(targetDef.target_type || "").toLowerCase().trim() === "fortress" &&
        !(isInPlayCard && String(card.inGameType || "").toLowerCase() === "site") &&
        cardAlign === "neutral" &&
        (matchesCardType(activeTypeForAlign, "city") ||
          (Array.isArray(card.sides) && card.sides.some((s) => matchesCardType(s?.Type || "", "city"))));
      if (!cardAlign.includes(targetDef.alignment.toLowerCase()) && !impliedByHierarchy && !sideAlignMatch && !isCityGoodFortressMatch) {
        this._logTargetRejection(card, "alignment", `expected=${targetDef.alignment} actual=${cardAlign || "none"}`, context);
        return false;
      }
    }

    // 3. Check testament filter (Bucket 3: "OT" or "NT")
    if (targetDef.testament && !this._matchesTestament(card, targetDef.testament)) {
      this._logTargetRejection(card, "testament", `expected=${targetDef.testament}`, context);
      return false;
    }

    // 4. Check references filter (Bucket 4: Biblical Book Citations)
    if (Array.isArray(targetDef.references) && targetDef.references.length > 0) {
      let cardRef = card.Reference || "";
      let ordirList = card.ORDIR;
      if (!cardRef && card.templateId) {
        try {
          const { CardRepository } = require("../../../shared/CardRepository");
          const dbCard = CardRepository.getById(card.templateId) || CardRepository.get(card.templateId);
          if (dbCard) {
            cardRef = dbCard.Reference || "";
            if (!ordirList || ordirList.length === 0) ordirList = dbCard.ORDIR;
          }
        } catch (_e) { }
      }
      const cardRefStr = String(cardRef || "").toLowerCase();
      const ordirStr = Array.isArray(ordirList) ? ordirList.join(" ").toLowerCase() : "";
      const hasRefMatch = targetDef.references.some((ref) => {
        const needle = String(ref || "").trim().toLowerCase();
        if (!needle) return false;
        if (ordirStr.includes(needle)) return true;
        const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = new RegExp(`(^|[^a-zA-Z0-9])${esc}([^a-zA-Z0-9]|$)`, "i");
        return regex.test(cardRefStr) || cardRefStr.startsWith(needle);
      });
      if (!hasRefMatch) {
        return false;
      }
    }

    // 5. Check card type filter using taxonomy and subtype resolution (Bucket 1: Canonical base types)
    const rawType = (targetDef.target_type || "").toLowerCase().trim();
    if (rawType) {
      if (rawType === "self" || rawType === "this card") {
        if (context.sourceCard && card.id !== context.sourceCard.id) return false;
      } else if (SideAttributeEvaluator.isCityCard(card)) {
        const evalZone = context.candidateZone || card.zone;
        const cityTypeMatched = SideAttributeEvaluator.matchesCityCardType(card, rawType, {
          candidateZone: evalZone,
        });
        const citySubtypeMatched = !isBaseCardType(rawType) && matchesCardSubtype(card, rawType);
        if (!cityTypeMatched && !citySubtypeMatched) {
          this._logTargetRejection(
            card,
            "target_type",
            `expected=${rawType} actual=${SideAttributeEvaluator.resolveEffectiveCardTypes(card, { candidateZone: evalZone }).join("/")}`,
            context
          );
          return false;
        }
      } else {
        const isInPlayTypeCheck = IN_PLAY_SURFACE_ZONES.has(card.zone);
        let activeType = (isInPlayTypeCheck && card.inGameType)
          ? card.inGameType
          : (card.Type || "");

        if (!activeType && card.templateId) {
          try {
            const { CardRepository } = require("../../../shared/CardRepository");
            activeType = CardRepository.getById(card.templateId)?.Type || "";
          } catch (_e) { }
        }

        if (!activeType) {
          if (BattleCharacterClassifier.isHero(card)) activeType = "Hero";
          else if (BattleCharacterClassifier.isEvilCharacter(card)) activeType = "Evil Character";
          else if (card.IsEnhancement || BattleCharacterClassifier.isGoodEnhancement(card) || BattleCharacterClassifier.isEvilEnhancement(card)) activeType = "Enhancement";
          else if (card.IsArtifact) activeType = "Artifact";
          else if (card.isLostSoul || (card.Name && card.Name.startsWith("Lost Soul"))) activeType = "Lost Soul";
        }

        const allowsWeaponEnhancement =
          rawType === "character" &&
          Array.isArray(targetDef.classes) &&
          targetDef.classes.some((c) => /^weapon$/i.test(String(c || "")));
        const isHumanLostSoulMatch =
          (rawType === "lost_soul" || rawType === "lost soul" || rawType === "lost_souls") &&
          SpecialTargetingRules.isCapturedHumanLostSoul(card, targetDef);
        const sideTypeMatch =
          !(isInPlayTypeCheck && card.inGameType) &&
          Array.isArray(card.sides) &&
          card.sides.length > 1 &&
          card.sides.some((s) => s?.Type && matchesTargetType(card, rawType, s.Type));
        if (
          !isHumanLostSoulMatch &&
          !matchesTargetType(card, rawType, activeType) &&
          !(allowsWeaponEnhancement && matchesTargetType(card, "enhancement", activeType)) &&
          !sideTypeMatch
        ) {
          this._logTargetRejection(card, "target_type", `expected=${rawType} actual=${activeType || "none"}`, context);
          return false;
        }
      }
    }

    // 6. Check brigades filter (Bucket 5: Specific Brigade Colors)
    if (Array.isArray(targetDef.brigades) && targetDef.brigades.length > 0) {
      const cardBrigades = CombatClassifier.getEffectiveBrigades(card);
      if (!CombatClassifier.matchesBrigades(card, targetDef.brigades)) {
        this._logTargetRejection(card, "brigades", `expected=${targetDef.brigades.join(",")} actual=${cardBrigades.join(",") || "none"}`, context);
        return false;
      }
    }

    // 7. Check card titles filter (Bucket 6: Specifically named titles & IDs)
    if (Array.isArray(targetDef.card_titles) && targetDef.card_titles.length > 0) {
      if (!this._matchesCardTitles(card, targetDef.card_titles)) {
        this._logTargetRejection(card, "card_titles", `expected=${targetDef.card_titles.join(",")}`, context);
        return false;
      }
    }

    // 8. Check identifiers & ORDIR filter (Bucket 2: 100% strict ORDIR matching)
    if (Array.isArray(targetDef.identifiers) && targetDef.identifiers.length > 0) {
      let idents = targetDef.identifiers;
      if (act === AST_ACTIONS.SET_IMMUNITY || act === AST_ACTIONS.PROTECT || act === AST_ACTIONS.IMMUNE || act.includes("protect") || act.includes("immune")) {
        idents = idents.filter((id) => {
          const l = String(id).toLowerCase();
          return !l.includes("discard") && !l.includes("capture") && !l.includes("harm") &&
            !l.includes("convert") && !l.includes("banish") && !l.includes("remove") &&
            !l.includes("ability") && !l.includes("evil card") && !l.includes("opponent");
        });
      }
      if (idents.length > 0) {
        const normalizedIdents = idents.filter((id) => {
          const l = String(id || "").trim().toLowerCase();
          if (l === "or" && (Array.isArray(targetDef.classes) && targetDef.classes.length > 0 || targetDef.gender || typeof targetDef.is_generic === "boolean" || typeof targetDef.is_human === "boolean")) {
            return false;
          }
          return true;
        });

        const constraintIdents = [];
        const stateIdents = [];
        const standardIdents = [];

        for (const id of normalizedIdents) {
          const trimmed = String(id || "").trim();
          const low = trimmed.toLowerCase();
          if (low === "opposite gender") {
            const refCard =
              context.referenceCard ||
              context.selectedCard ||
              context.actorCard ||
              (GenderEvaluator.resolveCardGender(context.sourceCard) ? context.sourceCard : null);
            if (!GenderEvaluator.matchesOppositeGender(card, refCard, { targetDef })) {
              return false;
            }
          } else if (CONSTRAINT_IDENT_REGEX.test(low)) {
            constraintIdents.push(low);
          } else if (STATE_IDENT_REGEX.test(low)) {
            stateIdents.push(low);
          } else if (trimmed) {
            standardIdents.push(trimmed);
          }
        }

        for (const constraint of constraintIdents) {
          if (!this._matchesConstraintIdentifier(card, constraint, targetDef)) {
            return false;
          }
        }

        for (const stateIdent of stateIdents) {
          if (!this._matchesBattleStateIdentifier(card, stateIdent, context)) {
            return false;
          }
        }

        if (standardIdents.length > 0) {
          const hasIdentMatch = standardIdents.some((id) =>
            SideAttributeEvaluator.matchesOrdirIdentifier(card, id, { targetDef })
          );
          if (!hasIdentMatch) {
            this._logTargetRejection(card, "identifiers", `expected=${standardIdents.join(",")}`, context);
            return false;
          }
        }
      }
    }

    // 9. Structured constraints (gender, booleans, classes, stat/state/relative filters, used_by, ability meta)
    if (!this._matchesStructuredConstraints(card, targetDef, context, { includeTestament: false })) {
      this._logTargetRejection(card, "structured_constraints", "failed structured constraints", context);
      return false;
    }

    // 10. Protection check: protected or immune cards/zones cannot be targeted
    if (this._isCardOrZoneProtected(card, targetDef, context)) {
      return false;
    }

    return true;
  }

  /**
   * Emits a debug-level target rejection log entry when debug logging is enabled.
   *
   * @private
   */
  static _logTargetRejection(card, reason, detail, context = {}) {
    const debugOn = typeof logger.isLevelEnabled === "function"
      ? logger.isLevelEnabled("debug")
      : logger.level === "debug";
    if (!debugOn) return;
    const zone = context?.candidateZone || card?.zone || "?";
    // Skip per-card rejection logs for deck/pile searches to avoid flooding debug logs.
    if (
      zone !== ZONES.BATTLEFIELD &&
      zone !== ZONES.TERRITORY &&
      zone !== ZONES.SET_ASIDE &&
      zone !== ZONES.HAND &&
      zone !== "in_play" &&
      zone !== "battle"
    ) {
      return;
    }
    const cardLabel = `${card?.Name || card?.card_name || "unknown"}(${card?.id || "?"})`;
    const srcLabel = context?.sourceCard
      ? `${context.sourceCard.Name || context.sourceCard.card_name || "unknown"}(${context.sourceCard.id || "?"})`
      : "none";
    const action = context?.actionType || "?";
    logger.debug(`[TargetSelectionService] Rejected ${cardLabel} in ${zone} for action=${action} src=${srcLabel} reason=${reason}${detail ? ` (${detail})` : ""}`);
  }

  /**
   * Emits a debug-level log entry when an entire zone/pile is skipped due to zone protection.
   *
   * @private
   */
  static _logZoneRejection(player, zone, action, sourceCard, zoneProt) {
    const debugOn = typeof logger.isLevelEnabled === "function"
      ? logger.isLevelEnabled("debug")
      : logger.level === "debug";
    if (!debugOn) return;
    const srcLabel = sourceCard
      ? `${sourceCard.Name || sourceCard.card_name || "unknown"}(${sourceCard.id || "?"})`
      : "none";
    logger.debug(`[TargetSelectionService] Skipped zone=${zone} owner=${player?.name || player?.sessionId || "?"} for action=${action || "?"} src=${srcLabel} protector=${zoneProt.protectorName || zoneProt.protectorCardId || "?"} reason=${zoneProt.reason}`);
  }

  /**
   * Determines whether a card carries an ability (used by REG Interrupt/Negate separate
   * card-vs-ability targeting checks).
   *
   * @private
   */
  static _cardHasAbility(card, room) {
    if (!card) return false;
    if (card.hasAbility === false) return false;
    if (card.SpecialAbility || card.specialAbility) return true;
    if (card.templateId) {
      const { AbilityLookup } = require("./AbilityLookup");
      const abilities = AbilityLookup.resolveAbilities(card.templateId, {
        card,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        includePassiveModifiers: true,
      });
      if (abilities.length > 0) return true;
      if (room) {
        const { AbilityExecutionLedger, EXECUTION_STATUS } = require("../services/AbilityExecutionLedger");
        const recs = AbilityExecutionLedger.queryEntries(room, {
          cardId: card.id,
          statuses: [EXECUTION_STATUS.ACTIVE, EXECUTION_STATUS.COMPLETED],
        });
        if (recs.length > 0) return true;
      }
      return false;
    }
    if (card.SpecialAbility === "" || card.specialAbility === "") return false;
    return true;
  }

  /**
   * Evaluates both card-level protection (`isProtected`) and zone-level protection (`isZoneProtected`).
   * For NEGATE/INTERRUPT actions, honors REG v11.1.0 L1839-1840 / L1954-1956 / L2023-2024:
   * card-only protection does not prevent targeting the ability on the card.
   *
   * @private
   */
  static _isCardOrZoneProtected(card, targetDef = {}, context = {}) {
    if (context.skipProtection || !context.sourceCard) return false;
    const actionType = context.actionType || targetDef.action;
    const protCtx = {
      room: context.room,
      actorCard: context.actorCard,
      strengthDelta: context.strengthDelta,
      toughnessDelta: context.toughnessDelta,
      statDirection: context.statDirection,
      sideProtectedResolver:
        actionType === AST_ACTIONS.WITHDRAW || actionType === AST_ACTIONS.IGNORE
          ? (tc, modType, ctx) => {
              if (!tc?.templateId) return false;
              const { AbilityLookup } = require("./AbilityLookup");
              return AbilityLookup.isSideProtectedFrom(tc.templateId, modType, {
                room: context.room,
                card: tc,
                inGameType: tc.inGameType,
                inGameAlignment: tc.inGameAlignment,
                ...ctx,
              });
            }
          : undefined,
    };

    if (actionType === AST_ACTIONS.NEGATE || actionType === AST_ACTIONS.INTERRUPT) {
      if (actionType === AST_ACTIONS.NEGATE) {
        const { AbilityControlHelper } = require("./handlers/AbilityControlHelper");
        if (AbilityControlHelper.isCardCannotBeNegated(context.room, card, context.sourceCard, context.ability)) {
          this._logTargetRejection(card, "cannot_be_negated", "card has active cannot_be_negated protection", context);
          return true;
        }
      }
      const targetCheck = AbilityModifierService.canTargetAbility({
        sourceCard: context.sourceCard,
        sourceAbility: context.ability || null,
        targetCard: card,
        actionType,
        hasAbility: this._cardHasAbility(card, context.room),
        context: protCtx,
      });
      if (!targetCheck.canTarget) {
        const cardProt = ProtectionService.explainProtection(card, context.sourceCard, actionType, protCtx);
        this._logTargetRejection(
          card,
          "protection",
          `modifierReason=${targetCheck.reason || "protected"} protReason=${cardProt.reason || "none"} protector=${cardProt.protectorCardId || card.id}`,
          context
        );
        return true;
      }
    } else {
      const cardProt = ProtectionService.explainProtection(card, context.sourceCard, actionType, protCtx);
      if (cardProt.protected) {
        this._logTargetRejection(
          card,
          "protection",
          `protReason=${cardProt.reason} protector=${cardProt.protectorCardId}`,
          context
        );
        return true;
      }
    }

    const zone = context.candidateZone || card.zone;
    const ownerId = context.candidateOwnerId || card.controllerId || card.ownerId;
    const owner = context.room?.state?.players?.get?.(ownerId);
    if (context.room && owner && zone) {
      const zoneProt = ProtectionService.explainZoneProtection(context.room, owner, zone, context.sourceCard, actionType, context);
      if (zoneProt.protected) {
        this._logTargetRejection(
          card,
          "zone_protection",
          `zoneProtReason=${zoneProt.reason} protector=${zoneProt.protectorName || zoneProt.protectorCardId}`,
          context
        );
        return true;
      }
    }
    return false;
  }

  /**
   * Evaluates negative and exception identifier phrases that remain in AST identifiers
   * (e.g. "non-warrior", "non-weapon", "except a human", "except warrior class").
   *
   * @private
   * @param {object} card Candidate card instance.
   * @param {string} constraint Lowercased constraint phrase.
   * @param {object} targetDef Selector definition.
   * @returns {boolean} True if candidate card satisfies the constraint.
   */
  static _matchesConstraintIdentifier(card, constraint, targetDef) {
    const warriorClass = CANONICAL_CLASSES.find((c) => /^warrior$/i.test(c)) || "Warrior";
    const weaponClass = CANONICAL_CLASSES.find((c) => /^weapon$/i.test(c)) || "Weapon";
    if (/^(?:non-warrior(?:\s+class)?|except\s+warrior(?:\s+class)?)$/.test(constraint)) {
      return !SideAttributeEvaluator.matchesClasses(card, [warriorClass], { targetDef });
    }
    if (/^non-weapon(?:\s+class)?$/.test(constraint)) {
      return !SideAttributeEvaluator.matchesClasses(card, [weaponClass], { targetDef });
    }
    if (/^except\s+(?:(?:a|an)\s+)?human$/.test(constraint)) {
      return SideAttributeEvaluator.resolveIsHuman(card, { targetDef }) !== true;
    }
    if (/^except\s+non-human$/.test(constraint)) {
      return SideAttributeEvaluator.resolveIsHuman(card, { targetDef }) === true;
    }
    const cardAlign = this.resolveActiveInPlayAlignment(card);
    if (/^except\s+good\s+warriors?$/.test(constraint)) {
      return !(cardAlign.includes("good") && SideAttributeEvaluator.matchesClasses(card, [warriorClass], { targetDef }));
    }
    if (/^except\s+good\s+weapons?$/.test(constraint)) {
      return !(cardAlign.includes("good") && SideAttributeEvaluator.matchesClasses(card, [weaponClass], { targetDef }));
    }
    if (/^except\s+lost\s+souls?$/.test(constraint)) {
      const activeType = card.inGameType || card.Type || "";
      return !(matchesTargetType(card, "lost_soul", activeType) || card.zone === ZONES.LAND_OF_BONDAGE || card.isLostSoul);
    }
    return true;
  }

  /**
   * Resolves a card's active lowercase alignment string, honoring `inGameAlignment`
   * and the chosen `inGameType` side for dual-sided cards currently in play (including
   * `artifact`, `territory`, `battlefield`, `set_aside`, and `land_of_bondage`).
   *
   * @param {object} card Candidate card instance.
   * @returns {string} Lowercased active alignment string.
   */
  static resolveActiveInPlayAlignment(card) {
    if (!card) return "";
    if (card.inGameAlignment) {
      return String(card.inGameAlignment).toLowerCase();
    }
    const isInPlay = IN_PLAY_SURFACE_ZONES.has(card.zone);
    if (isInPlay && (card.inGameType || card.isFlipped || card.currentSide === "bottom" || card.currentSide === 1)) {
      const sides = SideAttributeEvaluator.extractSides(card);
      if (Array.isArray(sides) && sides.length > 1) {
        const activeIdx = resolveActiveSideIndex(card, sides);
        const sideAlign = sides[activeIdx]?.Alignment || sides[activeIdx]?.alignment || "";
        if (sideAlign) {
          return String(sideAlign).toLowerCase();
        }
      }
      if (card.inGameType) {
        const normType = normalizeTypeName(card.inGameType);
        if (NEUTRAL_ONLY_TYPES.has(normType)) return "neutral";
        if (GOOD_ONLY_TYPES.has(normType)) return "good";
        if (EVIL_ONLY_TYPES.has(normType)) return "evil";
      }
    }
    let fallbackAlign = card.Alignment || "";
    if (Array.isArray(fallbackAlign)) fallbackAlign = fallbackAlign.join("/");
    return String(fallbackAlign).toLowerCase();
  }

  /**
   * Evaluates runtime battlefield role identifiers (e.g. "blocking", "attacking").
   *
   * @private
   * @param {object} card Candidate card instance.
   * @param {string} stateIdent Lowercased battle-state identifier.
   * @param {object} [context={}] Filter context containing room state when available.
   * @returns {boolean} True if candidate card is currently in that battle role.
   */
  static _matchesBattleStateIdentifier(card, stateIdent, context = {}) {
    if (!card || card.zone !== ZONES.BATTLEFIELD) return false;
    const activePlayer = context?.room?.state?.activePlayer;
    const cardController = card.controllerId || card.ownerId;
    if (stateIdent === "blocking") {
      return activePlayer
        ? Boolean(cardController && cardController !== activePlayer)
        : BattleCharacterClassifier.isEvilCharacter(card);
    }
    if (stateIdent === "attacking") {
      return activePlayer
        ? Boolean(cardController && cardController === activePlayer)
        : BattleCharacterClassifier.isHero(card);
    }
    return true;
  }

  /**
   * Normalizes scope input to a string array.
   *
   * @private
   * @param {string|string[]} scopeInput Scope definition.
   * @returns {string[]} List of lowercase scope identifiers.
   */
  static _normalizeScopes(scopeInput) {
    if (Array.isArray(scopeInput)) {
      return scopeInput.map((s) => String(s || "").toLowerCase().trim()).filter(Boolean);
    }
    if (typeof scopeInput === "string" && scopeInput.trim()) {
      return [scopeInput.toLowerCase().trim()];
    }
    return [AST_SCOPES.IN_PLAY];
  }

  /**
   * Identifies if targeting criteria correspond to a pile rather than individual cards.
   *
   * @private
   * @param {string|string[]} scope Scope definition.
   * @param {string} targetType Target type.
   * @returns {boolean} True if effect targets a pile.
   */
  static _isPileTargeting(scope, targetType, targetDef = {}, context = {}) {
    const scopes = this._normalizeScopes(scope);
    const t = (targetType || "").toLowerCase().replace(/[\s_-]+/g, "_").trim();
    const pileScopes = ["deck", "discard_pile", "discard", "reserve_pile", "reserve", "banish_pile", "banish"];
    const hasPileScope = scopes.some((s) => pileScopes.includes(s));
    if (!hasPileScope) return false;

    // Card-level types or card filters always target cards inside piles, not the pile container itself
    const CARD_TYPES = [
      "card", "cards", "enhancement", "hero", "evil_character", "character",
      "artifact", "dominant", "lost_soul", "site", "fortress", "curse", "covenant",
      "good_enhancement", "evil_enhancement", "good_character"
    ];
    const hasCardFilters = Boolean(
      (targetDef.alignment && targetDef.alignment !== "either") ||
      (Array.isArray(targetDef.brigades) && targetDef.brigades.length > 0) ||
      (Array.isArray(targetDef.references) && targetDef.references.length > 0) ||
      (Array.isArray(targetDef.identifiers) && targetDef.identifiers.length > 0) ||
      (Array.isArray(targetDef.card_titles) && targetDef.card_titles.length > 0) ||
      (Array.isArray(targetDef.stat_filters) && targetDef.stat_filters.length > 0) ||
      (Array.isArray(targetDef.state_filters) && targetDef.state_filters.length > 0) ||
      (Array.isArray(targetDef.relative_filters) && targetDef.relative_filters.length > 0) ||
      (Array.isArray(targetDef.any_of) && targetDef.any_of.length > 0) ||
      (Array.isArray(targetDef.ability_target_actions) && targetDef.ability_target_actions.length > 0) ||
      (Array.isArray(targetDef.exclude_ability_actions) && targetDef.exclude_ability_actions.length > 0) ||
      Boolean(targetDef.exclude) ||
      targetDef.used_by != null ||
      targetDef.gender ||
      typeof targetDef.is_generic === "boolean" ||
      typeof targetDef.is_human === "boolean" ||
      typeof targetDef.is_cloud === "boolean" ||
      typeof targetDef.is_meek === "boolean" ||
      typeof targetDef.is_star === "boolean" ||
      typeof targetDef.is_gospel === "boolean" ||
      typeof targetDef.is_dual_icon === "boolean" ||
      (Array.isArray(targetDef.ability_text_contains) && targetDef.ability_text_contains.length > 0) ||
      (Array.isArray(targetDef.classes) && targetDef.classes.length > 0) ||
      targetDef.testament
    );
    if (CARD_TYPES.includes(t) || hasCardFilters) {
      const action = context.actionType || context.action || targetDef.action;
      const isCardTransfer = [
        AST_ACTIONS.UNDERDECK,
        AST_ACTIONS.TOPDECK,
        AST_ACTIONS.TAKE,
        AST_ACTIONS.BOUNCE,
        AST_ACTIONS.PLACE,
        AST_ACTIONS.SEARCH,
        AST_ACTIONS.PLAY,
        AST_ACTIONS.ACTIVATE_ARTIFACT,
        AST_ACTIONS.BAND,
        AST_ACTIONS.ADD_TO_BATTLE,
        AST_ACTIONS.SHUFFLE,
        AST_ACTIONS.RESERVE,
        AST_ACTIONS.CAPTURE,
        AST_ACTIONS.SET_ASIDE,
        AST_ACTIONS.EXCHANGE,
      ].includes(action);
      if (isCardTransfer || hasCardFilters || (t && t !== "card" && CARD_TYPES.includes(t))) {
        return false;
      }
    }

    const pileAction = context.actionType || context.action || targetDef.action;
    if (
      !t &&
      (targetDef.selection_mode === AST_SELECTION_MODES.MANUAL_CONTROLLER ||
        targetDef.selection_mode === AST_SELECTION_MODES.MANUAL_OPPONENT) &&
      pileAction !== AST_ACTIONS.SHUFFLE &&
      RESERVE_REMOVAL_ACTIONS.includes(pileAction)
    ) {
      return false;
    }
    if (
      !t &&
      targetDef.zone_owner === AST_ZONE_OWNERS.EITHER &&
      EITHER_PRIVATE_CHOICE_MODES.includes(targetDef.selection_mode) &&
      RESERVE_REMOVAL_ACTIONS.includes(pileAction) &&
      pileAction !== AST_ACTIONS.SHUFFLE &&
      pileAction !== AST_ACTIONS.DISCARD
    ) {
      return false;
    }
    if (pileAction === AST_ACTIONS.LOOK || pileAction === AST_ACTIONS.REVEAL) {
      if (targetDef.zone_owner !== AST_ZONE_OWNERS.EITHER) return false;
      if (targetDef.selection_mode === AST_SELECTION_MODES.MANUAL_CONTROLLER) return false;
      if (scopes.includes("deck")) {
        return !t || ["deck", "pile", "top_card"].includes(t);
      }
      return false;
    }

    if (scopes.includes("deck")) {
      return !t || ["deck", "pile", "top_card"].includes(t);
    }
    if (scopes.some((s) => ["discard_pile", "discard", "reserve_pile", "reserve", "banish_pile", "banish"].includes(s))) {
      return !t || ["discard_pile", "pile", "top_card", "deck", "reserve_pile", "banish_pile"].includes(t);
    }
    return false;
  }

  /**
   * Resolves relevant zone names for given target scopes.
   *
   * @private
   * @param {string|string[]} scope Scope definition.
   * @returns {string[]} Zone identifiers.
   */
  static _resolveTargetZones(scope) {
    const scopes = this._normalizeScopes(scope);
    const resolved = new Set();

    for (const s of scopes) {
      switch (s) {
        case "hand":
        case AST_SCOPES.HAND:
          resolved.add(ZONES.HAND);
          break;
        case "deck":
        case AST_SCOPES.DECK:
          resolved.add(ZONES.DECK);
          break;
        case "discard_pile":
        case "discard":
        case AST_SCOPES.DISCARD_PILE:
          resolved.add(ZONES.DISCARD);
          break;
        case "banish_pile":
        case "banish":
        case AST_SCOPES.BANISH_PILE:
          resolved.add(ZONES.BANISH);
          break;
        case "reserve_pile":
        case "reserve":
        case AST_SCOPES.RESERVE_PILE:
          resolved.add(ZONES.RESERVE);
          break;
        case "set_aside":
        case AST_SCOPES.SET_ASIDE:
          resolved.add(ZONES.SET_ASIDE);
          break;
        case "land_of_bondage":
        case AST_SCOPES.LAND_OF_BONDAGE:
          resolved.add(ZONES.LAND_OF_BONDAGE);
          break;
        case "land_of_redemption":
        case "land_of_promise":
        case AST_SCOPES.LAND_OF_REDEMPTION:
          resolved.add(ZONES.LAND_OF_REDEMPTION);
          break;
        case "artifact_pile":
        case "artifact":
        case AST_SCOPES.ARTIFACT_PILE:
          resolved.add(ZONES.ARTIFACT);
          break;
        case "territory":
        case AST_SCOPES.TERRITORY:
          resolved.add(ZONES.TERRITORY);
          break;
        case "battle":
        case "battlefield":
        case AST_SCOPES.BATTLE:
          resolved.add(ZONES.BATTLEFIELD);
          break;
        case "playing_surface":
          [
            ZONES.TERRITORY,
            ZONES.BATTLEFIELD,
            ZONES.LAND_OF_BONDAGE,
            ZONES.ARTIFACT,
            ZONES.SET_ASIDE,
            ZONES.LAND_OF_REDEMPTION,
          ].forEach((z) => resolved.add(z));
          break;
        case "any":
        case AST_SCOPES.ANY:
          [ZONES.TERRITORY, ZONES.BATTLEFIELD, ZONES.HAND, ZONES.DECK, ZONES.DISCARD, ZONES.RESERVE, ZONES.BANISH, ZONES.SET_ASIDE, ZONES.LAND_OF_BONDAGE, ZONES.LAND_OF_REDEMPTION, ZONES.ARTIFACT].forEach((z) => resolved.add(z));
          break;
        case "context_scope":
        case AST_SCOPES.CONTEXT_SCOPE:
          break;
        case "in_play":
        case AST_SCOPES.IN_PLAY:
        default:
          resolved.add(ZONES.TERRITORY);
          resolved.add(ZONES.BATTLEFIELD);
          break;
      }
    }

    return Array.from(resolved);
  }

  /**
   * Resolves concrete target zones for a given AST action and target selector,
   * applying REG v11.1.0 default set-aside targeting (All Other Effects*),
   * Land of Bondage inclusion, and Artifact Pile inclusion.
   *
   * @param {string|string[]} scope Scope definition.
   * @param {string} [action=""] AST action verb.
   * @param {object} [targetDef={}] AST target selector.
   * @returns {string[]} Resolved zone identifiers.
   */
  static resolveZonesForAction(scope, action = "", targetDef = {}) {
    const hasExplicitScope = Boolean(
      (Array.isArray(scope) && scope.length > 0) ||
      (typeof scope === "string" && scope.trim())
    );
    if (!hasExplicitScope && action === AST_ACTIONS.ACTIVATE_ARTIFACT) {
      return [ZONES.ARTIFACT, ZONES.HAND];
    }
    if (!hasExplicitScope && action === AST_ACTIONS.RESURRECT) {
      return [ZONES.DISCARD];
    }
    if (!hasExplicitScope && (action === AST_ACTIONS.ADD_TO_BATTLE || action === AST_ACTIONS.BAND)) {
      return [ZONES.HAND, ZONES.TERRITORY];
    }
    const zones = new Set(this._resolveTargetZones(scope));
    const normScopes = this._normalizeScopes(scope);

    const isAllSelection =
      targetDef.selection_mode === AST_SELECTION_MODES.AUTOMATIC_ALL ||
      targetDef.count?.fixed_value === "all";
    const normType = String(targetDef.target_type || "").toLowerCase().trim();

    // REG v11.1.0 lines 406-408 & 476-480: when no explicit scope is provided,
    // default playing-surface targeting includes set-aside areas. When scope is
    // explicitly provided (e.g. ["in_play"] vs ["in_play", "set_aside"]), honor it verbatim.
    if (
      !hasExplicitScope &&
      normScopes.includes(AST_SCOPES.IN_PLAY) &&
      (SpecialTargetingRules.IN_PLAY_OR_SET_ASIDE_ACTIONS.has(action) || action === "condition_check")
    ) {
      zones.add(ZONES.SET_ASIDE);
    }

    const isNegateCardInPlay =
      action === AST_ACTIONS.NEGATE &&
      (!normType || normType === "card" || normType === "cards");
    if (
      (normScopes.includes(AST_SCOPES.IN_PLAY) || normScopes.includes(AST_SCOPES.TERRITORY)) &&
      (SpecialTargetingRules.explicitlyTargetsLostSouls(targetDef) ||
        SpecialTargetingRules.explicitlyTargetsCaptured(targetDef, action) ||
        action === AST_ACTIONS.RELEASE ||
        isNegateCardInPlay ||
        (isAllSelection && (!normType || normType === "card" || normType === "cards")))
    ) {
      zones.add(ZONES.LAND_OF_BONDAGE);
    }
    if (action === AST_ACTIONS.RELEASE && (normScopes.includes(AST_SCOPES.IN_PLAY) || normScopes.includes(AST_SCOPES.TERRITORY))) {
      zones.add(ZONES.SET_ASIDE);
    }

    if (
      (normScopes.includes(AST_SCOPES.IN_PLAY) || normScopes.includes(AST_SCOPES.TERRITORY)) &&
      (SpecialTargetingRules.explicitlyTargetsFaceDownOrInactive(targetDef) ||
        (isAllSelection && (!normType || normType === "card" || normType === "cards" || normType === "artifact")))
    ) {
      zones.add(ZONES.ARTIFACT);
    }

    return Array.from(zones);
  }

  /**
   * Resolves list of players according to AST zone ownership constraints.
   *
   * @private
   * @param {import('../../rooms/GameRoom').GameRoom} room Active room.
   * @param {object} actingPlayer Acting player.
   * @param {string} [zoneOwner=AST_ZONE_OWNERS.EITHER] Zone owner filter.
   * @returns {Array<object>} Players to scan.
   */
  static _getPlayersToScan(room, actingPlayer, zoneOwner = AST_ZONE_OWNERS.EITHER, context = null) {
    if (!room?.state?.players) return [];
    return Array.from(room.state.players.values()).filter((p) => {
      const isSelf = p.sessionId === actingPlayer.sessionId;
      if (zoneOwner === AST_ZONE_OWNERS.CONTROLLER) return isSelf;
      if (zoneOwner === AST_ZONE_OWNERS.OPPONENT) return !isSelf;
      if (zoneOwner === AST_ZONE_OWNERS.TARGET_PLAYER) {
        const targetId = context?.targetPlayer?.sessionId || context?.targetPlayerId || actingPlayer?.sessionId;
        return Boolean(targetId && p.sessionId === targetId);
      }
      return true;
    });
  }
}

module.exports = { TargetSelectionService };

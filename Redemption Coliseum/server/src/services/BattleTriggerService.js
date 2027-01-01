// server/src/services/BattleTriggerService.js
const { ZONES } = require("../../../shared/zones");
const { ActionType } = require("../../../shared/actions");
const { AST_ACTIVATION_MODES } = require("../../../shared/astConstants");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { StaticAbilityService } = require("./StaticAbilityService");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { EffectChronicleService } = require("./EffectChronicleService");
const { ChronicleHistoryService } = require("./ChronicleHistoryService");
const { ChronicleRollbackService } = require("./ChronicleRollbackService");
const { ChronicleItem } = require("../state/EffectChronicleState");
const { CHRONICLE_STATUS } = require("../../../shared/effectChronicleConstants");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { SideAttributeEvaluator } = require("../../../shared/rules/SideAttributeEvaluator");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { NegateSuppressionService } = require("./NegateSuppressionService");
const logger = require("../utils/logger");

/**
 * Service managing battlefield entrance and battle primitive triggers (Rescue Attempt & Block).
 * Evaluates triggers when characters enter the Field of Battle and delegates them to the Effect Chronicle.
 */
class BattleTriggerService {
  /**
   * Evaluates and dispatches battle entrance triggers when cards move to the battlefield.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Game room instance.
   * @param {object} player Player initiating the movement.
   * @param {Array<object>} movedCards Cards that were moved.
   * @param {object} message Original move message payload.
   * @returns {Array<object>} Results of trigger checks.
   */
  static onCardEnteredBattlefield(room, player, movedCards, message) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (isArena) {
      logger.debug(
        "[BattleTriggerService] Arena mode active: skipping automatic battle entry triggers."
      );
      return [];
    }
    if (room?._isReactivatingEffects > 0) {
      return [];
    }
    if (!Array.isArray(movedCards) || movedCards.length === 0) {
      return [];
    }
    if (message.from === ZONES.BATTLEFIELD || message.to !== ZONES.BATTLEFIELD) {
      return [];
    }

    const { BattleNextCardInterceptorService } = require("./BattleNextCardInterceptorService");
    const interceptRes = BattleNextCardInterceptorService.processBattleCardEntry(room, player, movedCards);
    const activeMovedCards = interceptRes.removedCardIds.size > 0
      ? movedCards.filter((c) => c && !interceptRes.removedCardIds.has(c.id))
      : movedCards;
    if (activeMovedCards.length === 0) {
      return [];
    }

    const { BattleActivationOrderService } = require("./BattleActivationOrderService");
    const {
      orderedItems,
      triggeredCards,
      skippedRecords,
      tabletopFallbackCards,
    } = BattleActivationOrderService.buildGroupQueue(room, player, activeMovedCards, {
      findBattleEntryAstAbilities: this.findBattleEntryAstAbilities.bind(this),
      resolveAbilityFlags: this._resolveAbilityFlags.bind(this),
      hasNoExecutableSpecialAbility: (c) => SideAttributeEvaluator.hasNoExecutableSpecialAbility(c),
    });

    for (const skip of skippedRecords) {
      this._recordSkippedBattleAbilitiesToChronicle(
        room,
        skip.card,
        skip.controllerId,
        skip.actionType,
        skip.skippedBattleAbilities
      );
    }

    const fallbackItems = tabletopFallbackCards.map(({ card, actionType, controllerId }) => ({
      card,
      controllerId,
      actionType,
      abilityId: "",
      effectStepIndex: -1,
      effectLabel: EffectLabelFormatter.formatTabletopFallbackLabel(card, actionType),
      isOptional: true,
      activationStep: 2,
      sourceKind: "written",
    }));

    const combinedItems = [...orderedItems, ...fallbackItems];
    const hasEnqueued = combinedItems.length > 0;
    const isChronicleAlreadyBusy = Boolean(
      room?.state?.effectChronicle?.isResolving ||
      (room?.state?.effectChronicle?.items?.length || 0) > 0 ||
      room?._activeBattleActivationStep > 0
    );

    // Emit Step 6 verification triggers deferred so they execute in Step 9 (or immediately if no Steps 2-8 queued)
    if (!message?._skipStep6Triggers) {
      BattleActivationOrderService.emitStep6BattleStatusTriggers(room, player, activeMovedCards, {
        deferToPending: hasEnqueued || isChronicleAlreadyBusy,
      });
    }

    if (hasEnqueued) {
      const firstControllerId = combinedItems[0].controllerId || player?.sessionId || "";
      const firstActionType = combinedItems[0].actionType || ActionType.RESCUE_ATTEMPT;
      EffectChronicleService.enqueueCards(
        room,
        combinedItems,
        firstControllerId,
        firstActionType,
        {
          autoExecute: true,
          autoExecuteSupported: true,
          prepend: Boolean(message?._prependChronicle),
          orderByActivationStep: !message?._prependChronicle,
        }
      );
    }

    const results = [];
    for (const tc of triggeredCards) {
      results.push({
        triggered: true,
        actionType: tc.actionType,
        cardId: tc.card.id,
        abilityId: tc.abilityIds[0] || "",
        abilityIds: tc.abilityIds,
      });
    }
    for (const skip of skippedRecords) {
      results.push({
        triggered: false,
        reason: skip.skippedBattleAbilities[0]?.reason || "CONDITIONS_UNMET",
        cardId: skip.card.id,
      });
    }
    for (const fb of tabletopFallbackCards) {
      results.push({
        triggered: true,
        actionType: fb.actionType,
        cardId: fb.card.id,
        tabletopFallback: true,
      });
    }
    return results;
  }

  /**
   * Handles battle entry trigger for a single card.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active GameRoom instance.
   * @param {object} player Acting player.
   * @param {object} card Card instance entering the battlefield.
   * @param {object} message Movement message payload.
   * @returns {object | null} Execution summary or null if skipped.
   */
  static handleCardBattleEntry(room, player, card, message) {
    if (!card || card.isFaceDown) return null;
    const { matchesTargetType } = require("../../../shared/cardHierarchy");
    const isHeroChar = this.isHero(card);
    const isEvilChar = this.isEvilCharacter(card);
    const isGoodEnh = this.isGoodEnhancement(card);
    const isEvilEnh = this.isEvilEnhancement(card);
    const isSite = matchesTargetType(card, "site", card.inGameType || card.Type || "");

    if (!isHeroChar && !isEvilChar && !isGoodEnh && !isEvilEnh && !isSite) {
      logger.debug(
        `[BattleTriggerService] Card '${card.Name}' (${card.id}) is neither a battle character, enhancement, nor site. Skipping.`
      );
      return null;
    }

    let actionType;
    if (isHeroChar) {
      actionType = ActionType.RESCUE_ATTEMPT;
    } else if (isEvilChar) {
      actionType = ActionType.BLOCK_RESCUE;
    } else if (isGoodEnh) {
      actionType = ActionType.PLAY_GOOD_ENHANCEMENT;
    } else if (isEvilEnh) {
      actionType = ActionType.PLAY_EVIL_ENHANCEMENT;
    } else {
      actionType = ActionType.ACTIVATE_ABILITY;
    }
    const controllerId = card.controllerId || player?.sessionId;
    card._lastCostPaid = false;

    // 1. Try finding automated AST battle entrance abilities in printed order
    const skippedBattleAbilities = [];
    let astEntries = this.findBattleEntryAstAbilities(room, player, card, actionType, skippedBattleAbilities);
    if (isSite) {
      if (!BattleCharacterClassifier.isRainbowSite(card)) {
        // REG v11.1.0 Sites: non-rainbow Sites activate when put in play; upon entering battle
        // only explicit `on_enters_battle` triggers or unactivated `static` abilities fire.
        astEntries = astEntries.filter(({ ability }) => {
          const events = BattleCharacterClassifier.normalizeTriggerEvents(ability?.trigger_event);
          if (events.some((ev) => ev === "on_enters_battle" || ev.includes("enters battle"))) {
            return true;
          }
          const mode = String(ability?.activation_mode || "").toLowerCase();
          return mode === AST_ACTIVATION_MODES.STATIC && !StaticAbilityService.hasActiveStaticAbility(room, card.id, ability?.ability_id);
        });
      }
      if (astEntries.length > 0) {
        return this._enqueueBattleAbilities(room, card, controllerId, actionType, astEntries, {
          prepend: Boolean(message?._prependChronicle),
        });
      }
      return { triggered: false, reason: "SITE_NO_BATTLE_ENTRY_ABILITY", cardId: card.id };
    }
    if (astEntries.length > 0) {
      return this._enqueueBattleAbilities(room, card, controllerId, actionType, astEntries, {
        prepend: Boolean(message?._prependChronicle),
      });
    }
    if (skippedBattleAbilities.length > 0) {
      this._recordSkippedBattleAbilitiesToChronicle(
        room,
        card,
        controllerId,
        actionType,
        skippedBattleAbilities
      );
      return { triggered: false, reason: skippedBattleAbilities[0].reason || "CONDITIONS_UNMET", cardId: card.id };
    }
    if (
      card.templateId &&
      AbilityLookup.hasModeledAbilities(card.templateId, {
        actionType,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        isStarCard: card.IsStarCard,
        card,
      })
    ) {
      logger.debug(
        `[BattleTriggerService] Card '${card.Name}' (${card.id}) has modeled non-battle-entry AST abilities. Skipping tabletop fallback.`
      );
      return { triggered: false, reason: "NO_MATCHING_BATTLE_TRIGGER", cardId: card.id };
    }

    // 2. Tabletop fallback: Check for non-star special abilities on the card
    const specialAbility = (card.SpecialAbility || card.specialAbility || "").trim();
    if (!specialAbility || SideAttributeEvaluator.hasNoExecutableSpecialAbility(card)) {
      logger.debug(
        `[BattleTriggerService] Card '${card.Name}' (${card.id}) has no special ability. Skipping.`
      );
      return { triggered: false, reason: "NO_SPECIAL_ABILITY", cardId: card.id };
    }

    if (
      card.IsStarCard &&
      specialAbility.toUpperCase().startsWith("STAR:") &&
      !this._hasBattleAbilityHeader(specialAbility)
    ) {
      logger.debug(
        `[BattleTriggerService] Star card '${card.Name}' has only Star ability. Skipping battle entry.`
      );
      return { triggered: false, reason: "STAR_ABILITY_ONLY", cardId: card.id };
    }

    logger.info(
      `[BattleTriggerService] Enqueueing tabletop special ability for '${card.Name}' (${card.id}) for '${actionType}'.`
    );

    EffectChronicleService.enqueueCards(
      room,
      [card],
      controllerId,
      actionType,
      {
        autoExecute: true,
        autoExecuteSupported: true,
        prepend: Boolean(message?._prependChronicle),
        abilityId: "",
        effectLabel: EffectLabelFormatter.formatTabletopFallbackLabel(card, actionType),
        isOptional: true,
      }
    );

    return {
      triggered: true,
      actionType,
      cardId: card.id,
      tabletopFallback: true,
    };
  }

  /**
   * Finds all matching, conditional AST entrance abilities for a card in printed order,
   * preserving choice_groups as unified single entries.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Game room.
   * @param {object} player Acting player.
   * @param {object} card In-game card.
   * @param {string} actionType Battle action type.
   * @returns {Array<{ ability: object, abilityId: string, choiceGroup: string, isSupported: boolean, isChoice: boolean, isOptional: boolean }>} Ordered enqueue descriptors.
   */
  static findBattleEntryAstAbilities(room, player, card, actionType, skippedOut = null) {
    const templateId = card?.templateId;
    if (!templateId || !AbilityLookup.hasLogic(templateId)) return [];

    const abilities = AbilityLookup.resolveAbilities(templateId, {
      actionType,
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
      isStarCard: card.IsStarCard,
      card,
    });
    if (!abilities || abilities.length === 0) return [];

    const matching = abilities.filter(
      (a) =>
        this.isAbilityTriggeredOnBattleEntry(a, actionType, card) &&
        this.matchesTriggerParticipants(a, { room, player, card }) &&
        !(
          String(a.activation_mode || "").toLowerCase() === AST_ACTIVATION_MODES.STATIC &&
          StaticAbilityService.hasActiveStaticAbility(room, card.id, a.ability_id)
        )
    );
    if (matching.length === 0) return [];

    const entries = [];
    const seenChoiceGroups = new Set();
    const isMultiAbilityCard = abilities.length > 1;
    const actingId = card?.controllerId || player?.sessionId || "";
    const sideModifiers = AbilityLookup.getSideLimitModifiers(templateId, {
      inGameType: card.inGameType,
      inGameAlignment: card.inGameAlignment,
      card,
    });

    for (const ability of matching) {
      if (ability.choice_group) {
        if (seenChoiceGroups.has(ability.choice_group)) continue;
        seenChoiceGroups.add(ability.choice_group);

        const groupAbilities = abilities.filter(
          (a) => a.choice_group === ability.choice_group
        );
        const unsuppressedGroup = groupAbilities.filter(
          (a) => !NegateSuppressionService.isAbilitySuppressed(room, card, a)
        );
        if (unsuppressedGroup.length === 0) {
          if (Array.isArray(skippedOut)) {
            skippedOut.push({
              ability: groupAbilities[0],
              groupAbilities,
              reason: "SUPPRESSED_BY_ONGOING_NEGATE",
            });
          }
          continue;
        }
        const anyConditionAndLimitMet = unsuppressedGroup.some(
          (a) =>
            (entries.length > 0 || ConditionEvaluator.evaluate(a.conditions, { room, player, card }).valid) &&
            AbilityActivationTracker.canActivate(room, {
              playerId: actingId,
              card,
              ability: a,
              sideModifiers,
            }).allowed
        );
        if (!anyConditionAndLimitMet) {
          if (Array.isArray(skippedOut)) {
            const anyConditionMet = unsuppressedGroup.some(
              (a) => ConditionEvaluator.evaluate(a.conditions, { room, player, card }).valid
            );
            skippedOut.push({
              ability: groupAbilities[0],
              groupAbilities,
              reason: anyConditionMet ? "ACTIVATION_LIMIT_REACHED" : "CONDITIONS_UNMET",
            });
          }
          continue;
        }

        entries.push({
          ability: unsuppressedGroup[0],
          groupAbilities: unsuppressedGroup,
          abilityId: "",
          choiceGroup: ability.choice_group,
          isSupported: unsuppressedGroup.some((a) => this._isSupportedAstAbility(a)),
          isChoice: true,
          isOptional: unsuppressedGroup.some((a) => Boolean(a.is_optional)),
        });
        continue;
      }

      if (NegateSuppressionService.isAbilitySuppressed(room, card, ability)) {
        if (Array.isArray(skippedOut)) {
          skippedOut.push({ ability, reason: "SUPPRESSED_BY_ONGOING_NEGATE" });
        }
        continue;
      }

      const limitCheck = AbilityActivationTracker.canActivate(room, {
        playerId: actingId,
        card,
        ability,
        sideModifiers,
      });
      if (!limitCheck.allowed) {
        if (Array.isArray(skippedOut)) {
          skippedOut.push({ ability, reason: "ACTIVATION_LIMIT_REACHED" });
        }
        continue;
      }

      // Defer condition evaluation to execution time if an earlier ability on this card
      // is already queued and may change the board/cost state before this ability resolves.
      if (entries.length === 0) {
        const evalResult = ConditionEvaluator.evaluate(ability.conditions, {
          room,
          player,
          card,
        });
        if (!evalResult.valid) {
          if (Array.isArray(skippedOut)) {
            skippedOut.push({ ability, reason: "CONDITIONS_UNMET" });
          }
          continue;
        }
      }

      const flags = this._resolveAbilityFlags(card, ability, {
        ignoreTextMayFallback: isMultiAbilityCard,
      });
      entries.push({
        ability,
        abilityId: flags.isChoice ? "" : ability.ability_id,
        choiceGroup: "",
        ...flags,
      });
    }

    return entries;
  }

  /**
   * Finds a matching, conditional AST entrance ability for a card (backwards-compatible single selector).
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Game room.
   * @param {object} player Acting player.
   * @param {object} card In-game card.
   * @param {string} actionType Battle action type.
   * @returns {object | null} Valid AST ability or null.
   */
  static findBattleEntryAstAbility(room, player, card, actionType) {
    const entries = this.findBattleEntryAstAbilities(room, player, card, actionType);
    if (entries.length === 0) return null;

    const validAbilities = entries.map((e) => e.ability);

    // Prioritize supported AST abilities (e.g. Draw) and optional abilities
    const supportedOptional = validAbilities.find(
      (a) => a.is_optional && this._isSupportedAstAbility(a)
    );
    if (supportedOptional) return supportedOptional;

    const supported = validAbilities.find((a) => this._isSupportedAstAbility(a));
    if (supported) return supported;

    const optional = validAbilities.find((a) => a.is_optional);
    if (optional) return optional;

    return validAbilities[0];
  }

  /**
   * Enqueues one or more resolved AST battle-entry descriptors for a card in order.
   *
   * @private
   */
  static _enqueueBattleAbilities(room, card, controllerId, actionType, entries, enqueueOpts = {}) {
    const firstAbilityId = entries[0]?.ability?.ability_id || "";
    const abilityIds = entries.map((e) => e.ability?.ability_id).filter(Boolean);

    logger.info(
      `[BattleTriggerService] Enqueueing ${entries.length} AST ability/abilities for '${card.Name}' (${abilityIds.join(", ")}) for '${actionType}'.`
    );

    const queueItems = [];
    const timestamp = Date.now();
    for (let idx = 0; idx < entries.length; idx++) {
      const entry = entries[idx];
      if (entry.isChoice) {
        queueItems.push({
          card,
          abilityId: entry.abilityId,
          effectStepIndex: -1,
          effectLabel: EffectLabelFormatter.formatChoiceGroupLabel(
            entry.groupAbilities || (entry.ability ? [entry.ability] : []),
            card
          ),
          isOptional: entry.isOptional,
          choiceGroup: entry.choiceGroup,
        });
        continue;
      }

      const sortedEffects = AbilityLookup.getOrderedAbilitySteps(entry.ability);
      if (sortedEffects.length > 0) {
        const groupId = `grp_${timestamp}_${idx}_${card.id || "c"}_${entry.abilityId || "ab"}`;
        for (let stepIdx = 0; stepIdx < sortedEffects.length; stepIdx++) {
          queueItems.push({
            card,
            abilityId: entry.abilityId,
            effectStepIndex: stepIdx,
            effectLabel: EffectLabelFormatter.formatSingleEffectLabel(sortedEffects[stepIdx], card),
            isOptional: stepIdx === 0
              ? Boolean(entry.isOptional || sortedEffects[stepIdx]?.is_optional)
              : Boolean(sortedEffects[stepIdx]?.is_optional),
            choiceGroup: "",
            abilityGroupId: groupId,
          });
        }
      } else {
        queueItems.push({
          card,
          abilityId: entry.abilityId,
          effectStepIndex: -1,
          effectLabel: EffectLabelFormatter.formatTabletopFallbackLabel(card, actionType),
          isOptional: entry.isOptional,
          choiceGroup: entry.choiceGroup,
        });
      }
    }

    EffectChronicleService.enqueueCards(
      room,
      queueItems,
      controllerId,
      actionType,
      {
        autoExecute: true,
        autoExecuteSupported: true,
        prepend: Boolean(enqueueOpts.prepend),
      }
    );

    return {
      triggered: true,
      actionType,
      cardId: card.id,
      abilityId: firstAbilityId,
      abilityIds,
    };
  }

  static _isSupportedAstAbility(ability) {
    const { AstEffectRunner } = require("../ast/AstEffectRunner");
    const firstEffectAction = ability?.effects?.[0]?.action;
    if (!firstEffectAction || !AstEffectRunner?._handlers?.[firstEffectAction]) {
      return false;
    }
    if (Array.isArray(ability?.costs) && ability.costs.length > 0) {
      return ability.costs.every((c) => Boolean(c?.action && AstEffectRunner?._handlers?.[c.action]));
    }
    return true;
  }

  static isDominant(card) {
    return BattleCharacterClassifier.isDominant(card);
  }

  /**
   * Handles ability triggering when a Dominant card is played from hand.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Game room instance.
   * @param {object} player Acting player.
   * @param {object} card In-game Dominant card.
   * @param {object} message Original move message.
   * @returns {object | null} Execution summary or null if skipped.
   */
  static onDominantPlayed(room, player, card, message) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (isArena) return null;
    if (!card || card.isFaceDown || !BattleCharacterClassifier.isDominant(card)) return null;

    const actionType = ActionType.ACTIVATE_ABILITY;
    const controllerId = card.controllerId || player?.sessionId;
    card._lastCostPaid = false;

    // 1. Try finding automated AST abilities for the Dominant
    const skippedDomAbilities = [];
    const astEntries = this.findBattleEntryAstAbilities(room, player, card, actionType, skippedDomAbilities);
    if (astEntries.length > 0) {
      return this._enqueueBattleAbilities(room, card, controllerId, actionType, astEntries, {
        prepend: Boolean(message?._prependChronicle),
      });
    }
    if (skippedDomAbilities.length > 0) {
      this._recordSkippedBattleAbilitiesToChronicle(
        room,
        card,
        controllerId,
        actionType,
        skippedDomAbilities
      );
      return { triggered: false, reason: skippedDomAbilities[0].reason || "CONDITIONS_UNMET", cardId: card.id };
    }
    if (
      card.templateId &&
      AbilityLookup.hasModeledAbilities(card.templateId, {
        actionType,
        inGameType: card.inGameType,
        inGameAlignment: card.inGameAlignment,
        isStarCard: card.IsStarCard,
        card,
      })
    ) {
      return { triggered: false, reason: "NO_MATCHING_BATTLE_TRIGGER", cardId: card.id };
    }

    // 2. Tabletop fallback for Dominants with abilities
    const specialAbility = (card.SpecialAbility || card.specialAbility || "").trim();
    if (specialAbility && !SideAttributeEvaluator.hasNoExecutableSpecialAbility(card)) {
      logger.info(
        `[BattleTriggerService] Enqueueing tabletop special ability for Dominant '${card.Name}' (${card.id}) for '${actionType}'.`
      );
      EffectChronicleService.enqueueCards(
        room,
        [card],
        controllerId,
        actionType,
        {
          autoExecute: true,
          autoExecuteSupported: false,
          prepend: Boolean(message?._prependChronicle),
          abilityId: "",
          effectLabel: EffectLabelFormatter.formatTabletopFallbackLabel(card, actionType),
          isOptional: true,
        }
      );
      return {
        triggered: true,
        actionType,
        cardId: card.id,
        tabletopFallback: true,
      };
    }

    return null;
  }

  /**
   * Resolves ability support, choice-group membership, and optionality.
   * Excludes negative "may not" prohibitions from triggering the "may" optionality heuristic.
   *
   * @param {Object} card
   * @param {Object} astAbility
   * @param {Object} [options={}]
   * @param {boolean} [options.ignoreTextMayFallback=false] Skip whole-card text "may" heuristic on multi-ability cards.
   * @returns {{ isSupported: boolean, isChoice: boolean, isOptional: boolean }}
   */
  static _resolveAbilityFlags(card, astAbility, { ignoreTextMayFallback = false } = {}) {
    const specialAbilityText = card.SpecialAbility || card.specialAbility || "";
    const hasMayKeyword = !ignoreTextMayFallback && /\bmay\b(?!\s+not\b)/i.test(specialAbilityText);
    const isSupported = this._isSupportedAstAbility(astAbility);
    const isChoice = Boolean(astAbility.choice_group);
    const isStaticMandatory =
      astAbility.activation_mode === AST_ACTIVATION_MODES.STATIC &&
      astAbility.is_optional !== true &&
      !isChoice &&
      isSupported;
    const hasExplicitStepOptional =
      Array.isArray(astAbility.effects) && astAbility.effects.some((e) => e?.is_optional === true);
    const isOptional =
      isStaticMandatory || (hasExplicitStepOptional && astAbility.is_optional !== true && !isChoice)
        ? false
        : Boolean(astAbility.is_optional || hasMayKeyword || isChoice || !isSupported);
    return { isSupported, isChoice, isOptional };
  }

  static isHero(card) {
    return BattleCharacterClassifier.isHero(card);
  }

  static isEvilCharacter(card) {
    return BattleCharacterClassifier.isEvilCharacter(card);
  }

  static isGoodEnhancement(card) {
    return BattleCharacterClassifier.isGoodEnhancement(card);
  }

  static isEvilEnhancement(card) {
    return BattleCharacterClassifier.isEvilEnhancement(card);
  }

  static isLastCharacterInBattle(battlefield, targetCard, ownerId) {
    return BattleCharacterClassifier.isLastCharacterInBattle(battlefield, targetCard, ownerId);
  }

  static isAbilityTriggeredOnBattleEntry(ability, actionType, card = null) {
    return BattleCharacterClassifier.isAbilityTriggeredOnBattleEntry(ability, actionType, card);
  }

  /**
   * Validates typed `trigger_subject` and `trigger_source` TargetSelectors on a triggered ability.
   *
   * @param {object} ability AST ability node.
   * @param {object} [context={}] Trigger context (`room`, `player`, `card`, `subjectCard`, `triggerSourceCard`).
   * @returns {boolean} True when trigger participants match or are unspecified.
   */
  static matchesTriggerParticipants(ability, context = {}) {
    if (!ability) return true;
    const {
      room,
      player,
      card,
      subjectCard = null,
      triggerSourceCard = null,
      triggerSourceAbility = null,
      triggerSourceControllerId = "",
      requireTriggerSource = false,
    } = context;
    const actingId = player?.sessionId || card?.controllerId || card?.ownerId || "";
    const { TargetSelectionService } = require("../ast/TargetSelectionService");

    const matchesParticipant = (participantCard, selectorDef, opts = {}) => {
      if (!selectorDef || typeof selectorDef !== "object") return true;
      if (!participantCard) return false;
      const owner = String(selectorDef.zone_owner || "").toLowerCase();
      const pOwner = opts.overrideOwnerId || participantCard.controllerId || participantCard.ownerId || "";
      if (owner === "controller" && actingId && pOwner && pOwner !== actingId) return false;
      if (owner === "opponent" && actingId && pOwner && pOwner === actingId) return false;

      const candidateZone = TargetSelectionService.isCardSetAside(participantCard)
        ? ZONES.SET_ASIDE
        : participantCard.zone;
      const hasAnyOf = Array.isArray(selectorDef.any_of) && selectorDef.any_of.length > 0;
      if (opts.checkScope && !hasAnyOf && Array.isArray(selectorDef.scope) && selectorDef.scope.length > 0 && candidateZone) {
        const allowedZones = TargetSelectionService.resolveZonesForAction(
          selectorDef.scope,
          context.actionType || selectorDef.action || "",
          selectorDef
        );
        if (allowedZones.length > 0 && !allowedZones.includes(candidateZone)) {
          return false;
        }
      }

      return TargetSelectionService.matchesFilter(participantCard, selectorDef, {
        room,
        actingPlayer: player,
        sourceCard: card,
        candidateZone,
        candidateOwnerId: pOwner,
        triggerSourceAbility: opts.participantAbility || null,
        skipProtection: Boolean(opts.skipProtection),
        isTriggerParticipantCheck: true,
      });
    };

    if (ability.trigger_subject && typeof ability.trigger_subject === "object") {
      if (ability.trigger_subject.targets_abilities) {
        if (!triggerSourceCard) {
          return false;
        }
        if (!matchesParticipant(triggerSourceCard, ability.trigger_subject, {
          overrideOwnerId: triggerSourceControllerId,
          participantAbility: triggerSourceAbility,
          skipProtection: true,
        })) {
          return false;
        }
      } else if (!matchesParticipant(subjectCard || card, ability.trigger_subject)) {
        return false;
      }
    }

    if (ability.trigger_source && typeof ability.trigger_source === "object") {
      if (triggerSourceCard) {
        if (!matchesParticipant(triggerSourceCard, ability.trigger_source, {
          overrideOwnerId: triggerSourceControllerId,
          participantAbility: triggerSourceAbility,
          skipProtection: true,
          checkScope: true,
        })) {
          return false;
        }
      } else if (requireTriggerSource) {
        return false;
      }
    }

    return true;
  }

  /**
   * Records battle-entry AST abilities that were skipped due to unmet conditions or activation
   * limits into Effect Chronicle Phase History so both human and bot card plays remain visible.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active GameRoom.
   * @param {object} card Played card instance.
   * @param {string} controllerId Controlling player sessionId.
   * @param {string} actionType ActionType of the play.
   * @param {Array<{ ability: object, groupAbilities?: Array<object>, reason: string }>} skippedEntries
   * @private
   */
  static _recordSkippedBattleAbilitiesToChronicle(room, card, controllerId, actionType, skippedEntries) {
    const chronicle = room?.state?.effectChronicle;
    if (!chronicle || !Array.isArray(skippedEntries) || skippedEntries.length === 0) return;

    const timestamp = Date.now();
    skippedEntries.forEach((entry, idx) => {
      const ab = entry.ability;
      const resultSummary =
        entry.reason === "SUPPRESSED_BY_ONGOING_NEGATE"
          ? "Skipped (negated)"
          : entry.reason === "ACTIVATION_LIMIT_REACHED"
            ? "Skipped (activation limit reached)"
            : "Skipped (condition unmet)";
      const sortedSteps = ab ? AbilityLookup.getOrderedAbilitySteps(ab) : [];
      const effectLabel = entry.groupAbilities?.length > 1
        ? EffectLabelFormatter.formatChoiceGroupLabel(entry.groupAbilities, card)
        : (sortedSteps.length > 0
            ? EffectLabelFormatter.formatSingleEffectLabel(sortedSteps[0], card)
            : EffectLabelFormatter.formatTabletopFallbackLabel(card, actionType));

      const item = new ChronicleItem({
        id: `chronicle_skip_${timestamp}_${idx}_${card.id || "card"}`,
        cardId: card.id || "",
        templateId: card.templateId || "",
        controllerId: controllerId || "",
        actionType: actionType || "",
        title: card.Name || card.name || "Card",
        description: card.SpecialAbility || card.specialAbility || "",
        effectLabel,
        resultSummary,
        effectStepIndex: -1,
        status: CHRONICLE_STATUS.PASSED,
        order: (chronicle.history?.length || 0) + 1,
        abilityId: ab?.ability_id || "",
        isOptional: Boolean(ab?.is_optional),
      });

      const historyRec = ChronicleHistoryService.recordHistory(
        chronicle,
        item,
        CHRONICLE_STATUS.PASSED,
        resultSummary
      );
      ChronicleRollbackService.recordResolution(room, {
        itemData: ChronicleRollbackService.cloneChronicleItemData(item),
        historyItemId: historyRec?.id || item.id,
        snapshots: [],
        wasInteractiveRoot: false,
        action: actionType,
        targetCardIds: [],
      });
    });
  }

  static _hasBattleAbilityHeader(text) {
    return BattleCharacterClassifier.hasBattleAbilityHeader(text);
  }
}

module.exports = { BattleTriggerService };

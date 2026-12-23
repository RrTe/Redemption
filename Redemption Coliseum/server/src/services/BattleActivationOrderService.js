// server/src/services/BattleActivationOrderService.js
const { AST_ACTIONS, AST_ACTIVATION_MODES, AST_ZONE_OWNERS } = require("../../../shared/astConstants");
const { ActionType } = require("../../../shared/actions");
const { ZONES } = require("../../../shared/zones");
const { CombatClassifier } = require("../../../shared/rules/CombatClassifier");
const { matchesTargetType } = require("../../../shared/cardHierarchy");
const { AbilityActivationTracker } = require("../../../shared/rules/AbilityActivationTracker");
const { AbilityLookup } = require("../ast/AbilityLookup");
const { ConditionEvaluator } = require("../ast/ConditionEvaluator");
const { EffectLabelFormatter } = require("../ast/EffectLabelFormatter");
const { BattleCharacterClassifier } = require("./BattleCharacterClassifier");
const { NegateSuppressionService } = require("./NegateSuppressionService");
const { StaticAbilityService } = require("./StaticAbilityService");
const { ChronicleRollbackService } = require("./ChronicleRollbackService");
const logger = require("../utils/logger");

/**
 * Official 9-step REG Ability Activation Order (REG v11.1.0 p. 16).
 */
const BATTLE_ACTIVATION_STEPS = Object.freeze({
  STATUS_VERIFY: 1,
  WRITTEN_ABILITIES: 2,
  GAINED_ABILITIES: 3,
  EQUIPPED_WEAPON_ABILITIES: 4,
  MOVE_SAME_SIDE: 5,
  VERIFY_BEGINS_OR_BLOCKED: 6,
  MOVE_OPPOSITE_SIDE: 7,
  SIDE_BATTLE: 8,
  PENDING_TRIGGERS: 9,
});

const MOVE_TO_BATTLE_ACTIONS = new Set([
  AST_ACTIONS.PLAY,
  AST_ACTIONS.TAKE,
  AST_ACTIONS.PLACE,
  AST_ACTIONS.RESURRECT,
]);

const OPPOSITE_SIDE_BATTLE_ACTIONS = new Set([
  AST_ACTIONS.CHOOSE_OPPONENT,
  AST_ACTIONS.PRESENT,
]);

const CHARACTER_TARGET_TYPES = new Set([
  "character",
  "hero",
  "evil_character",
  "evil character",
  "good_character",
  "good character",
]);

/**
 * Coordinates the official 9-step REG Ability Activation Order when one or more
 * characters enter battle as a group (including nested Step 5 battle entries,
 * gained abilities, equipped weapons, opposite-side moves, side battles, and
 * deferred Step 9 triggered abilities).
 */
class BattleActivationOrderService {
  /**
   * Resolves the backing RoomState from a room or state reference.
   *
   * @param {object} roomOrState GameRoom instance or RoomState.
   * @returns {object|null} State object or null.
   */
  static _getState(roomOrState) {
    if (!roomOrState) return null;
    if (roomOrState.state && !roomOrState.state._roomRef) {
      roomOrState.state._roomRef = roomOrState;
    }
    return roomOrState.state || roomOrState;
  }

  /**
   * Ensures the non-schema per-battle activated battle-entry ability set exists on state.
   *
   * @param {object} roomOrState GameRoom instance or RoomState.
   * @returns {Set<string>|null} Active battle-entry activation key set.
   */
  static ensureActivatedSet(roomOrState) {
    const state = this._getState(roomOrState);
    if (!state) return null;
    if (!(state._activatedBattleEntryAbilities instanceof Set)) {
      state._activatedBattleEntryAbilities = new Set();
    }
    return state._activatedBattleEntryAbilities;
  }

  /**
   * Builds a canonical battle-entry activation key for a card's ability, choice_group, or tabletop fallback.
   * Unifies all branches of a `choice_group` under one key so declined/unchosen options cannot re-trigger.
   *
   * @param {string} cardId In-game card instance ID.
   * @param {object} [descriptor={}] Ability descriptor (`choiceGroup`, `abilityId`, `ability`, `isTabletop`).
   * @returns {string} Canonical activation key.
   */
  static buildActivationKey(cardId, descriptor = {}) {
    if (!cardId) return "";
    if (descriptor.isTabletop) return `${cardId}:tabletop`;
    const cg = descriptor.choiceGroup || descriptor.ability?.choice_group || "";
    if (cg) return `${cardId}:cg:${cg}`;
    const abId =
      descriptor.ability?.parent_ability_id ||
      descriptor.abilityId ||
      descriptor.ability?.ability_id ||
      "default";
    return `${cardId}:ab:${abId}`;
  }

  /**
   * Checks whether a battle-entry ability key has already been activated during this battlefield stay.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} key Canonical activation key.
   * @returns {boolean} True if already activated.
   */
  static hasActivatedBattleEntry(roomOrState, key) {
    if (!key) return false;
    const set = this.ensureActivatedSet(roomOrState);
    return Boolean(set && set.has(key));
  }

  /**
   * Marks a battle-entry ability key as activated for this battlefield stay and records an Undo delta.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} key Canonical activation key.
   * @returns {boolean} True if newly added (false if already present).
   */
  static markActivatedBattleEntry(roomOrState, key) {
    if (!key) return false;
    const set = this.ensureActivatedSet(roomOrState);
    if (!set || set.has(key)) return false;
    set.add(key);
    const room = roomOrState?.state ? roomOrState : roomOrState?._roomRef;
    if (room) {
      ChronicleRollbackService.recordBattleEntryActivation(room, { op: "ADD", key });
    }
    return true;
  }

  /**
   * Clears all battle-entry activation keys for a card that leaves the Field of Battle
   * (e.g. withdrawn or negated), recording an Undo delta so Undo of a withdrawal restores them.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {string} cardId Card instance ID leaving battle.
   * @param {object} [options={}] Optional `{ isUndo }`.
   */
  static clearCardBattleEntryActivations(roomOrState, cardId, options = {}) {
    if (!cardId) return;
    const set = this.ensureActivatedSet(roomOrState);
    if (!set || set.size === 0) return;
    const prefix = `${cardId}:`;
    const removed = [];
    for (const key of Array.from(set)) {
      if (key.startsWith(prefix)) {
        set.delete(key);
        removed.push(key);
      }
    }
    if (removed.length > 0 && !options.isUndo) {
      const room = roomOrState?.state ? roomOrState : roomOrState?._roomRef;
      if (room) {
        ChronicleRollbackService.recordBattleEntryActivation(room, { op: "REMOVE", keys: removed });
      }
    }
  }

  /**
   * Reverts a recorded battle-entry activation tracking mutation during Chronicle Undo.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   * @param {object} delta Undo delta payload.
   */
  static applyUndoDelta(roomOrState, delta) {
    const set = this.ensureActivatedSet(roomOrState);
    if (!set || !delta) return;
    if (delta.op === "ADD" && delta.key) {
      set.delete(delta.key);
    } else if (delta.op === "REMOVE" && Array.isArray(delta.keys)) {
      for (const k of delta.keys) {
        if (k) set.add(k);
      }
    }
  }

  /**
   * Clears all battle-entry activation tracking at the end of a battle.
   *
   * @param {object} roomOrState GameRoom or RoomState.
   */
  static resetBattle(roomOrState) {
    const set = this.ensureActivatedSet(roomOrState);
    if (set) set.clear();
  }

  /**
   * Classifies a battle-entry ability (or choice_group entry) into its REG Ability Activation Order step (2, 3, 4, 5, 7, or 8).
   *
   * @param {object} ability AST ability node.
   * @param {object} card Card owning or carrying the ability.
   * @param {string} [sourceKind="written"] One of `"written"`, `"gained"`, or `"weapon"`.
   * @param {Array<object>|null} [groupAbilities=null] Optional choice_group member abilities.
   * @returns {number} REG activation step number.
   */
  static classifyAbilityStep(ability, card = null, sourceKind = "written", groupAbilities = null) {
    if (Array.isArray(groupAbilities) && groupAbilities.length > 1) {
      let minStep = Infinity;
      for (const ga of groupAbilities) {
        const s = this.classifyAbilityStep(ga, card, sourceKind, null);
        if (s < minStep) minStep = s;
      }
      if (Number.isFinite(minStep)) return minStep;
    }

    const effects = Array.isArray(ability?.effects) ? ability.effects : [];

    // Step 8: side battle effects
    if (effects.some((e) => String(e?.action || "").toLowerCase() === AST_ACTIONS.SIDE_BATTLE)) {
      return BATTLE_ACTIVATION_STEPS.SIDE_BATTLE;
    }

    // Step 7: move a character into the opposite side of battle
    if (effects.some((e) => this._movesCharacterToOppositeSide(e))) {
      return BATTLE_ACTIVATION_STEPS.MOVE_OPPOSITE_SIDE;
    }

    // Step 5: move a character into the same side of battle
    if (effects.some((e) => this._movesCharacterToSameSide(e, card))) {
      return BATTLE_ACTIVATION_STEPS.MOVE_SAME_SIDE;
    }

    if (sourceKind === "weapon") {
      return BATTLE_ACTIVATION_STEPS.EQUIPPED_WEAPON_ABILITIES;
    }
    if (sourceKind === "gained") {
      return BATTLE_ACTIVATION_STEPS.GAINED_ABILITIES;
    }
    return BATTLE_ACTIVATION_STEPS.WRITTEN_ABILITIES;
  }

  /**
   * Collects equipped Weapon Enhancements attached to `hostCard` in play.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} hostCard Entering character card.
   * @returns {Array<object>} Attached weapon enhancement cards.
   */
  static getEquippedWeapons(room, hostCard) {
    if (!room?.state || !hostCard?.id) return [];
    const { BattleService } = require("./BattleService");
    const seen = new Set();
    const weapons = [];

    const scanList = (list) => {
      if (!list) return;
      for (const c of list) {
        if (!c || !c.id || seen.has(c.id)) continue;
        if (c.attachedTo !== hostCard.id || c.isFaceDown) continue;
        if (!BattleService.isWeaponEnhancement(c)) continue;
        seen.add(c.id);
        weapons.push(c);
      }
    };

    scanList(room.state.battlefield);
    if (room.state.players && typeof room.state.players.values === "function") {
      for (const p of room.state.players.values()) {
        scanList(p?.[ZONES.TERRITORY]);
      }
    }
    return weapons;
  }

  /**
   * Collects executable gained abilities attached to a character in order gained.
   *
   * @param {object} card Entering character card.
   * @returns {Array<object>} Executable AST ability objects.
   */
  static getGainedAbilities(card) {
    if (!card) return [];
    const out = [];
    if (Array.isArray(card._grantedAbilities)) {
      for (const ab of card._grantedAbilities) {
        if (ab && typeof ab === "object" && Array.isArray(ab.effects) && ab.effects.length > 0) {
          out.push(ab);
        }
      }
    }
    if (Array.isArray(card._grantedEffects)) {
      for (const ge of card._grantedEffects) {
        const payload = ge?.payload;
        if (payload && typeof payload === "object" && Array.isArray(payload.effects) && payload.effects.length > 0) {
          out.push({
            ability_id: payload.ability_id || `gained_${ge.sourceCardId || "fx"}`,
            activation_mode: payload.activation_mode || AST_ACTIVATION_MODES.IMMEDIATE,
            is_optional: Boolean(payload.is_optional),
            conditions: payload.conditions || [],
            costs: payload.costs || [],
            effects: payload.effects,
            modifiers: payload.modifiers || [],
          });
        }
      }
    }
    return out;
  }

  /**
   * Collects and orders battle-entry ability queue items for a group of entering cards
   * strictly following REG Steps 2 -> 3 -> 4 -> 5 -> 7 -> 8.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} player Acting player.
   * @param {Array<object>} enteringCards Cards entering battle as a group.
   * @param {object} helpers Dependency callbacks from BattleTriggerService.
   * @returns {{
   *   orderedItems: Array<object>,
   *   triggeredCards: Array<{ card: object, actionType: string, abilityIds: string[] }>,
   *   skippedRecords: Array<object>,
   *   tabletopFallbackCards: Array<{ card: object, actionType: string, controllerId: string }>
   * }}
   */
  static buildGroupQueue(room, player, enteringCards, helpers) {
    const { BattleService } = require("./BattleService");
    const rawEntries = [];
    const skippedRecords = [];
    const tabletopFallbackCards = [];
    const triggeredCards = [];
    const seenEnteringIds = new Set();
    const enteringCharIds = new Set();
    for (const c of enteringCards || []) {
      if (c?.id && !c.isFaceDown && (BattleCharacterClassifier.isHero(c) || BattleCharacterClassifier.isEvilCharacter(c))) {
        enteringCharIds.add(c.id);
      }
    }

    // Collect keys already pending in the Effect Chronicle to prevent duplicate queue entries
    const pendingKeys = new Set();
    for (const existing of room?.state?.effectChronicle?.items || []) {
      if (!existing?.cardId) continue;
      if (existing._choiceGroup) {
        pendingKeys.add(`${existing.cardId}:cg:${existing._choiceGroup}`);
      } else if (existing.abilityId) {
        pendingKeys.add(`${existing.cardId}:ab:${existing.abilityId}`);
      } else {
        pendingKeys.add(`${existing.cardId}:tabletop`);
      }
    }

    const claimActivationKey = (cardId, descriptor) => {
      const key = this.buildActivationKey(cardId, descriptor);
      if (!key) return true;
      if (this.hasActivatedBattleEntry(room, key) || pendingKeys.has(key)) {
        return false;
      }
      this.markActivatedBattleEntry(room, key);
      pendingKeys.add(key);
      return true;
    };

    let cardSeq = 0;

    for (const card of enteringCards) {
      if (!card || card.isFaceDown) continue;
      if (card.id) {
        if (seenEnteringIds.has(card.id)) continue;
        seenEnteringIds.add(card.id);
      }
      const isHeroChar = BattleCharacterClassifier.isHero(card);
      const isEvilChar = BattleCharacterClassifier.isEvilCharacter(card);
      const isGoodEnh = BattleCharacterClassifier.isGoodEnhancement(card);
      const isEvilEnh = BattleCharacterClassifier.isEvilEnhancement(card);
      const isSite = !isHeroChar && !isEvilChar && !isGoodEnh && !isEvilEnh && matchesTargetType(card, "site", card.inGameType || card.Type || "");
      if (!isHeroChar && !isEvilChar && !isGoodEnh && !isEvilEnh && !isSite) continue;

      // Attached weapons accompanying an entering host character are processed at Step 4 under their host
      if ((isGoodEnh || isEvilEnh) && card.attachedTo && enteringCharIds.has(card.attachedTo) && BattleService.isWeaponEnhancement(card)) {
        continue;
      }

      const actionType = isHeroChar
        ? ActionType.RESCUE_ATTEMPT
        : isEvilChar
          ? ActionType.BLOCK_RESCUE
          : isGoodEnh
            ? ActionType.PLAY_GOOD_ENHANCEMENT
            : isEvilEnh
              ? ActionType.PLAY_EVIL_ENHANCEMENT
              : ActionType.ACTIVATE_ABILITY;
      const controllerId = card.controllerId || player?.sessionId || "";
      const cardController = (controllerId && room?.state?.players?.get?.(controllerId)) || player;
      const isEquippedWeaponEntry = Boolean((isGoodEnh || isEvilEnh) && card.attachedTo && BattleService.isWeaponEnhancement(card));
      card._lastCostPaid = false;

      const currentCardSeq = ++cardSeq;
      const skippedBattleAbilities = [];
      let writtenEntries = helpers.findBattleEntryAstAbilities(
        room,
        cardController,
        card,
        actionType,
        skippedBattleAbilities
      );

      if (isSite) {
        const isRainbowSite = BattleCharacterClassifier.getBrigades(card).some(
          (b) => b === "rainbow" || b.includes("rainbow")
        );
        if (!isRainbowSite) {
          writtenEntries = writtenEntries.filter(({ ability }) => {
            const events = BattleCharacterClassifier.normalizeTriggerEvents(ability?.trigger_event);
            if (events.some((ev) => ev === "on_enters_battle" || ev.includes("enters battle"))) {
              return true;
            }
            const mode = String(ability?.activation_mode || "").toLowerCase();
            return mode === AST_ACTIVATION_MODES.STATIC && !StaticAbilityService.hasActiveStaticAbility(room, card.id, ability?.ability_id);
          });
        }
        const acceptedSite = [];
        writtenEntries.forEach((entry, abIdx) => {
          if (!claimActivationKey(card.id, entry)) return;
          rawEntries.push({
            card,
            controllerId,
            actionType,
            entry,
            sourceKind: "written",
            activationStep: BATTLE_ACTIVATION_STEPS.WRITTEN_ABILITIES,
            cardOrder: currentCardSeq,
            abilityOrder: abIdx,
          });
          acceptedSite.push(entry);
        });
        if (acceptedSite.length > 0) {
          triggeredCards.push({
            card,
            actionType,
            abilityIds: acceptedSite.map((e) => e.ability?.ability_id).filter(Boolean),
          });
        }
        continue;
      }

      if (writtenEntries.length > 0) {
        // REG p. 16 Ability Activation Order applies to characters entering battle;
        // enhancements execute their abilities in written printed order (equipped weapons at Step 4).
        const writtenSourceKind = isEquippedWeaponEntry ? "weapon" : "written";
        const acceptedWritten = [];
        writtenEntries.forEach((entry, abIdx) => {
          if (!claimActivationKey(card.id, entry)) return;
          const step = (isHeroChar || isEvilChar || isEquippedWeaponEntry)
            ? this.classifyAbilityStep(entry.ability, card, writtenSourceKind, entry.groupAbilities || null)
            : BATTLE_ACTIVATION_STEPS.WRITTEN_ABILITIES;
          rawEntries.push({
            card,
            controllerId,
            actionType,
            entry,
            sourceKind: writtenSourceKind,
            activationStep: step,
            cardOrder: currentCardSeq,
            abilityOrder: abIdx,
          });
          acceptedWritten.push(entry);
        });
        if (acceptedWritten.length > 0) {
          triggeredCards.push({
            card,
            actionType,
            abilityIds: acceptedWritten.map((e) => e.ability?.ability_id).filter(Boolean),
          });
        }
      } else if (skippedBattleAbilities.length > 0) {
        skippedRecords.push({ card, controllerId, actionType, skippedBattleAbilities });
      } else if (
        !(
          card.templateId &&
          AbilityLookup.hasModeledAbilities(card.templateId, {
            actionType,
            inGameType: card.inGameType,
            inGameAlignment: card.inGameAlignment,
            isStarCard: card.IsStarCard,
            card,
          })
        )
      ) {
        const specialAbility = (card.SpecialAbility || card.specialAbility || "").trim();
        const isStarOnly =
          card.IsStarCard &&
          specialAbility.toUpperCase().startsWith("STAR:") &&
          !BattleCharacterClassifier.hasBattleAbilityHeader(specialAbility);
        if (
          specialAbility &&
          !isStarOnly &&
          !helpers.hasNoExecutableSpecialAbility(card) &&
          claimActivationKey(card.id, { isTabletop: true })
        ) {
          tabletopFallbackCards.push({ card, actionType, controllerId, cardOrder: currentCardSeq });
        }
      }

      // Step 3 (or 5/7/8 if movement/side-battle): gained abilities in order gained
      const gainedAbilities = this.getGainedAbilities(card);
      gainedAbilities.forEach((ab, gIdx) => {
        if (NegateSuppressionService.isAbilitySuppressed(room, card, ab)) return;
        const actingId = controllerId || player?.sessionId || "";
        if (!AbilityActivationTracker.canActivate(room, { playerId: actingId, card, ability: ab }).allowed) {
          return;
        }
        if (!ConditionEvaluator.evaluate(ab.conditions, { room, player: cardController, card }).valid) return;
        if (!claimActivationKey(card.id, { ability: ab, abilityId: ab.ability_id || "" })) return;
        const flags = helpers.resolveAbilityFlags(card, ab, { ignoreTextMayFallback: true });
        rawEntries.push({
          card,
          controllerId,
          actionType,
          entry: { ability: ab, abilityId: ab.ability_id || "", choiceGroup: "", ...flags },
          sourceKind: "gained",
          activationStep: this.classifyAbilityStep(ab, card, "gained"),
          cardOrder: currentCardSeq,
          abilityOrder: gIdx,
        });
      });

      // Step 4 (or 5/7/8 if movement/side-battle): equipped weapon abilities on THIS entering character
      if (isHeroChar || isEvilChar) {
        const weapons = this.getEquippedWeapons(room, card);
        let wSeq = 0;
        for (const weapon of weapons) {
          const weaponAction = CombatClassifier.isGoodEnhancement(weapon)
            ? ActionType.PLAY_GOOD_ENHANCEMENT
            : ActionType.PLAY_EVIL_ENHANCEMENT;
          const weaponControllerId = weapon.controllerId || controllerId;
          const weaponController = (weaponControllerId && room?.state?.players?.get?.(weaponControllerId)) || cardController;
          const weaponEntries = this._findWeaponBattleAbilities(room, weaponController, weapon, weaponAction, helpers);
          weaponEntries.forEach((wEntry, idx) => {
            if (!claimActivationKey(weapon.id, wEntry)) return;
            rawEntries.push({
              card: weapon,
              controllerId: weaponControllerId,
              actionType: weaponAction,
              entry: wEntry,
              sourceKind: "weapon",
              activationStep: this.classifyAbilityStep(wEntry.ability, weapon, "weapon", wEntry.groupAbilities || null),
              cardOrder: currentCardSeq * 100 + wSeq,
              abilityOrder: idx,
            });
          });
          wSeq++;
        }
      }
    }

    // Sort strictly by REG step -> character entry order -> printed/gained order
    rawEntries.sort((a, b) => {
      if (a.activationStep !== b.activationStep) return a.activationStep - b.activationStep;
      if (a.cardOrder !== b.cardOrder) return a.cardOrder - b.cardOrder;
      return a.abilityOrder - b.abilityOrder;
    });

    const timestamp = Date.now();
    const orderedItems = [];
    for (let idx = 0; idx < rawEntries.length; idx++) {
      const rec = rawEntries[idx];
      const { card, controllerId, actionType, entry, activationStep, sourceKind } = rec;
      if (entry.isChoice) {
        orderedItems.push({
          card,
          controllerId,
          actionType,
          abilityId: entry.abilityId,
          effectStepIndex: -1,
          effectLabel: EffectLabelFormatter.formatChoiceGroupLabel(
            entry.groupAbilities || (entry.ability ? [entry.ability] : []),
            card
          ),
          isOptional: entry.isOptional,
          choiceGroup: entry.choiceGroup,
          activationStep,
          sourceKind,
        });
        continue;
      }

      const sortedEffects = AbilityLookup.getOrderedAbilitySteps(entry.ability);
      if (sortedEffects.length > 0) {
        const groupId = `grp_${timestamp}_${idx}_${card.id || "c"}_${entry.abilityId || "ab"}`;
        for (let stepIdx = 0; stepIdx < sortedEffects.length; stepIdx++) {
          orderedItems.push({
            card,
            controllerId,
            actionType,
            abilityId: entry.abilityId,
            effectStepIndex: stepIdx,
            effectLabel: EffectLabelFormatter.formatSingleEffectLabel(sortedEffects[stepIdx], card),
            isOptional: stepIdx === 0
              ? Boolean(entry.isOptional || sortedEffects[stepIdx]?.is_optional)
              : Boolean(sortedEffects[stepIdx]?.is_optional),
            choiceGroup: "",
            abilityGroupId: groupId,
            activationStep,
            sourceKind,
          });
        }
      } else {
        orderedItems.push({
          card,
          controllerId,
          actionType,
          abilityId: entry.abilityId,
          effectStepIndex: -1,
          effectLabel: EffectLabelFormatter.formatTabletopFallbackLabel(card, actionType),
          isOptional: entry.isOptional,
          choiceGroup: entry.choiceGroup,
          activationStep,
          sourceKind,
        });
      }
    }

    return {
      orderedItems,
      triggeredCards,
      skippedRecords,
      tabletopFallbackCards,
    };
  }

  /**
   * Emits Step 6 verification triggers (`on_attack`, `on_attacked`, `on_blocked`) deferred
   * to the pending queue so they fire in Step 9 (Action Priority), or immediately when
   * no Step 2-8 Chronicle items are active.
   *
   * @param {import('../rooms/GameRoom').GameRoom} room Active game room.
   * @param {object} player Acting player.
   * @param {Array<object>} enteringCards Entering cards.
   * @param {object} [options={}] Optional `{ deferToPending }`.
   */
  static emitStep6BattleStatusTriggers(room, player, enteringCards, options = {}) {
    const isArena = Boolean(room?.state?.isArenaMode ?? room?.state?.isSandboxMode);
    if (!room?.state || isArena || room._isReactivatingEffects > 0 || !Array.isArray(enteringCards)) {
      return;
    }
    const { AST_TRIGGER_EVENTS } = require("../../../shared/astConstants");
    const { TriggeredEffectService } = require("./TriggeredEffectService");
    const { BattleService } = require("./BattleService");
    const activePlayerId = room.state.activePlayer;
    const defenderId = BattleService.getDefenderSessionId(room.state);
    const shouldDefer = Boolean(
      options.deferToPending ||
      room.state.effectChronicle?.isResolving ||
      (room.state.effectChronicle?.items?.length || 0) > 0 ||
      room._activeBattleActivationStep > 0
    );

    for (const card of enteringCards) {
      if (!card || card.isFaceDown) continue;
      const isChar = BattleCharacterClassifier.isHero(card) || BattleCharacterClassifier.isEvilCharacter(card);
      if (!isChar) continue;
      const playerId = card.controllerId || player?.sessionId;
      if (playerId === defenderId) {
        const activeHeroes = Array.from(room.state.battlefield || []).filter(
          (c) => c.controllerId === activePlayerId && CombatClassifier.isHero(c)
        );
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_BLOCKED, {
          subjectCards: activeHeroes,
          triggerSourceCard: card,
          deferToPending: shouldDefer,
        });
      } else if (playerId === activePlayerId) {
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_ATTACK, {
          subjectCards: [card],
          triggerSourceCard: card,
          excludeCardIds: [card.id],
          controllerFilter: activePlayerId,
          deferToPending: shouldDefer,
        });
        TriggeredEffectService.emitEvent(room, AST_TRIGGER_EVENTS.ON_ATTACKED, {
          subjectCard: card,
          triggerSourceCard: card,
          controllerFilter: defenderId,
          deferToPending: shouldDefer,
        });
      }
    }
  }

  /**
   * Inserts newly enqueued ChronicleItems according to REG `_activationStep` ordering.
   * For nested battle entries (while `activeStep > 0`), items with `step <= activeStep`
   * run immediately before any queued items belonging to a future step (`step > activeStep`).
   *
   * @param {Array<object>} existingItems Current `chronicle.items` array snapshot.
   * @param {Array<object>} newItems Newly created ChronicleItem instances.
   * @param {number} [activeStep=0] Currently executing REG step (0 if outside group activation).
   * @returns {Array<object>} Merged ordered item list.
   */
  static mergeOrderedChronicleItems(existingItems, newItems, activeStep = 0) {
    if (!Array.isArray(existingItems) || existingItems.length === 0) return [...newItems];
    if (!Array.isArray(newItems) || newItems.length === 0) return [...existingItems];

    const result = [...existingItems];
    const seenIds = new Set(result.map((i) => i?.id).filter(Boolean));
    for (const item of newItems) {
      if (!item || (item.id && seenIds.has(item.id))) continue;
      if (item.id) seenIds.add(item.id);
      const step = typeof item._activationStep === "number" ? item._activationStep : 0;
      if (step <= 0) {
        result.push(item);
        continue;
      }

      // Find first existing item whose `_activationStep` is strictly greater than `step`
      // (preserving FIFO order for equal steps). During nested battle entry (activeStep > 0),
      // items with `step <= activeStep` activate before any delayed future-step item (`> activeStep`).
      let insertAt = result.length;
      for (let i = 0; i < result.length; i++) {
        const existingStep = typeof result[i]?._activationStep === "number" ? result[i]._activationStep : 0;
        if (existingStep <= 0) continue;
        if (existingStep > step) {
          insertAt = i;
          break;
        }
        if (activeStep > 0 && step <= activeStep && existingStep > activeStep) {
          insertAt = i;
          break;
        }
      }
      result.splice(insertAt, 0, item);
    }
    return result;
  }

  /** @private */
  static _findWeaponBattleAbilities(room, player, weapon, weaponAction, helpers) {
    if (!weapon?.templateId || !AbilityLookup.hasLogic(weapon.templateId)) return [];
    const abilities = AbilityLookup.resolveAbilities(weapon.templateId, {
      actionType: weaponAction,
      inGameType: weapon.inGameType,
      inGameAlignment: weapon.inGameAlignment,
      isStarCard: weapon.IsStarCard,
      card: weapon,
    });
    if (!Array.isArray(abilities) || abilities.length === 0) return [];

    const out = [];
    const controllerId = weapon.controllerId || player?.sessionId || "";
    const sideModifiers = AbilityLookup.getSideLimitModifiers(weapon.templateId, {
      inGameType: weapon.inGameType,
      inGameAlignment: weapon.inGameAlignment,
      card: weapon,
    });
    for (const ab of abilities) {
      if (!BattleCharacterClassifier.isAbilityTriggeredOnBattleEntry(ab, weaponAction, weapon)) continue;
      if (
        String(ab.activation_mode || "").toLowerCase() === AST_ACTIVATION_MODES.STATIC &&
        StaticAbilityService.hasActiveStaticAbility(room, weapon.id, ab.ability_id)
      ) {
        continue;
      }
      if (NegateSuppressionService.isAbilitySuppressed(room, weapon, ab)) continue;
      if (!AbilityActivationTracker.canActivate(room, { playerId: controllerId, card: weapon, ability: ab, sideModifiers }).allowed) {
        continue;
      }
      if (!ConditionEvaluator.evaluate(ab.conditions, { room, player, card: weapon }).valid) continue;
      const flags = helpers.resolveAbilityFlags(weapon, ab, { ignoreTextMayFallback: abilities.length > 1 });
      out.push({ ability: ab, abilityId: ab.ability_id || "", choiceGroup: "", ...flags });
    }
    return out;
  }

  /** @private */
  static _movesCharacterToOppositeSide(effect) {
    if (!effect) return false;
    const action = String(effect.action || "").toLowerCase();
    if (OPPOSITE_SIDE_BATTLE_ACTIONS.has(action)) return true;
    if (action === AST_ACTIONS.TAUNT) {
      const dest = String(effect.destination || "").toLowerCase().trim();
      return dest === "battle" || dest === "battlefield";
    }
    if (action === AST_ACTIONS.ADD_TO_BATTLE) {
      return String(effect.target?.zone_owner || "").toLowerCase() === AST_ZONE_OWNERS.OPPONENT;
    }
    return false;
  }

  /** @private */
  static _movesCharacterToSameSide(effect, card) {
    if (!effect) return false;
    const action = String(effect.action || "").toLowerCase();
    if (action === AST_ACTIONS.BAND) return true;
    if (action === AST_ACTIONS.ADD_TO_BATTLE) {
      return String(effect.target?.zone_owner || "").toLowerCase() !== AST_ZONE_OWNERS.OPPONENT;
    }
    if (MOVE_TO_BATTLE_ACTIONS.has(action)) {
      const dest = String(effect.destination || "").toLowerCase();
      if (dest !== "battle" && dest !== "battlefield") return false;
      const tt = String(effect.target?.target_type || "").toLowerCase();
      if (CHARACTER_TARGET_TYPES.has(tt)) return true;
      if (!tt && card) {
        return BattleCharacterClassifier.isHero(card) || BattleCharacterClassifier.isEvilCharacter(card);
      }
    }
    return false;
  }
}

module.exports = {
  BATTLE_ACTIVATION_STEPS,
  BattleActivationOrderService,
};

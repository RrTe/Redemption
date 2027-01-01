import fs from "node:fs";
import { ZONES } from "../../../shared/zones.js";
import { CombatClassifier } from "../../../shared/rules/CombatClassifier.js";
import {
  AST_ACTIONS,
  AST_ACTIVATION_MODES,
  AST_CARD_SIDES,
  AST_SCOPES,
  AST_SELECTION_MODES,
  AST_ZONE_OWNERS,
} from "../../../shared/astConstants.js";
import {
  AST_MODIFIER_SCOPES,
  AST_PROTECTION_MODIFIERS,
  BATTLE_RESCUE_SELECTION_ID,
  DEFAULT_CARDS_LOGIC_PATH,
  DESTRUCTIVE_AST_ACTIONS,
  EFFECT_POLARITY,
  EXTRA_VALUE_AST_ACTIONS,
  REMOVAL_AST_ACTIONS,
  SPECIAL_INITIATIVE_CONTROL_ACTIONS,
  STRONG_BATTLE_EFFECT_ACTIONS,
  SUPPORT_AST_ACTIONS,
} from "../config.js";

const FALLBACK_BAND_ABILITY_ID = "fallback_band";
const SELF_OR_SIDE_MODIFIER_SCOPES = new Set([
  AST_MODIFIER_SCOPES.THIS_ABILITY,
  AST_MODIFIER_SCOPES.THIS_SIDE,
  AST_MODIFIER_SCOPES.THIS_CARD,
  AST_MODIFIER_SCOPES.ALL_ABILITIES,
]);
const SIDE_ONLY_MODIFIER_SCOPES = new Set([
  AST_MODIFIER_SCOPES.THIS_SIDE,
  AST_MODIFIER_SCOPES.THIS_CARD,
  AST_MODIFIER_SCOPES.ALL_ABILITIES,
]);
const MANUAL_SELECTION_MODES = new Set([
  AST_SELECTION_MODES.MANUAL_CONTROLLER,
  AST_SELECTION_MODES.MANUAL_OPPONENT,
]);

const SEARCHABLE_CARD_ZONES = [
  ZONES.HAND,
  ZONES.TERRITORY,
  ZONES.DISCARD,
  ZONES.BANISH,
  ZONES.RESERVE,
  ZONES.SET_ASIDE,
  ZONES.ARTIFACT,
  ZONES.LAND_OF_BONDAGE,
  ZONES.LAND_OF_REDEMPTION,
];

let defaultLookupInstance = null;

function resolveNumericMod(modSpec) {
  return typeof modSpec === "number" && Number.isFinite(modSpec) ? modSpec : null;
}

function resolveDirectionDelta(modSpec) {
  if (typeof modSpec === "number" && Number.isFinite(modSpec)) return modSpec;
  const mult = modSpec?.dynamic?.multiplier;
  return typeof mult === "number" && Number.isFinite(mult) ? mult : 0;
}

function normalizeStringList(rawValue) {
  if (Array.isArray(rawValue)) {
    return rawValue.map((v) => String(v || "").trim().toLowerCase()).filter(Boolean);
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim().toLowerCase();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

function normalizeScopes(rawScope) {
  if (Array.isArray(rawScope)) {
    return rawScope.map((s) => String(s || "").toLowerCase()).filter(Boolean);
  }
  if (typeof rawScope === "string" && rawScope) {
    return [rawScope.toLowerCase()];
  }
  return [];
}

function normalizeStepNode(node, isCost) {
  const action = String(node?.action || "").toLowerCase();
  const target = node?.target || {};
  const strengthMod = resolveNumericMod(node?.strength_mod);
  const toughnessMod = resolveNumericMod(node?.toughness_mod);
  const strengthDir = resolveDirectionDelta(node?.strength_mod);
  const toughnessDir = resolveDirectionDelta(node?.toughness_mod);

  const normalized = {
    step: Number(node?.step || 1),
    action,
    isCost,
    zoneOwner: String(target.zone_owner || "").toLowerCase(),
    scopes: normalizeScopes(target.scope),
    targetType: String(target.target_type || "").toLowerCase(),
    targetAlignment: String(target.alignment || "").toLowerCase(),
    targetBrigades: normalizeStringList(target.brigades ?? target.brigade),
    targetClasses: normalizeStringList(target.classes ?? target.class),
    targetIdentifiers: normalizeStringList(target.identifiers ?? target.identifier),
    abilityTargetActions: normalizeStringList(
      target.ability_target_actions ?? target.ability_target_action,
    ),
    excludeAbilityActions: normalizeStringList(
      target.exclude_ability_actions ?? target.exclude_ability_action,
    ),
    excludeSelf: Boolean(target.exclude_self),
    selectionMode: String(target.selection_mode || "").toLowerCase(),
    relativeFilters: Array.isArray(target.relative_filters) ? target.relative_filters : [],
    battleRestriction: String(node?.battle_restriction || "").toLowerCase(),
    rawTarget: target,
    strengthMod,
    toughnessMod,
    strengthDir,
    toughnessDir,
    hasDynamicMod: Boolean(
      (node?.strength_mod && typeof node.strength_mod === "object") ||
        (node?.toughness_mod && typeof node.toughness_mod === "object"),
    ),
    polarity: EFFECT_POLARITY.NEUTRAL,
  };
  normalized.polarity = AstMetadataLookup.classifyEffectPolarity(normalized);
  return normalized;
}

function detectStarAbility(ability, abilityId) {
  if (typeof ability?.is_star === "boolean") return ability.is_star;
  if (typeof ability?.isStar === "boolean") return ability.isStar;
  const events = Array.isArray(ability?.trigger_event)
    ? ability.trigger_event
    : ability?.trigger_event
      ? [ability.trigger_event]
      : [];
  if (events.some((e) => String(e || "").toLowerCase() === "star_phase")) return true;
  return /^star(?:_|$)/i.test(abilityId);
}

function hasUnconditionalModifier(modifiers, modifierType, allowedScopes) {
  if (!Array.isArray(modifiers) || modifiers.length === 0) return false;
  return modifiers.some((mod) => {
    if (String(mod?.modifier_type || "").toLowerCase() !== modifierType) return false;
    if (mod?.condition || (Array.isArray(mod?.conditions) && mod.conditions.length > 0)) {
      return false;
    }
    const appliesTo = String(mod?.applies_to || "").toLowerCase();
    return !appliesTo || allowedScopes.has(appliesTo);
  });
}

function normalizeAbility(ability, templateId, side) {
  const abilityId = String(ability?.ability_id || "");
  const costs = Array.isArray(ability?.costs)
    ? [...ability.costs].sort((a, b) => (a?.step || 1) - (b?.step || 1)).map((c) => normalizeStepNode(c, true))
    : [];
  const effects = Array.isArray(ability?.effects)
    ? [...ability.effects].sort((a, b) => (a?.step || 1) - (b?.step || 1)).map((e) => normalizeStepNode(e, false))
    : [];
  const modifiers = Array.isArray(ability?.modifiers) ? ability.modifiers : [];
  const cannotBeInterrupted =
    ability?.cannot_be_interrupted === true ||
    ability?.is_interruptible === false ||
    hasUnconditionalModifier(
      modifiers,
      AST_PROTECTION_MODIFIERS.CANNOT_BE_INTERRUPTED,
      SELF_OR_SIDE_MODIFIER_SCOPES,
    );
  const cannotBeNegated =
    ability?.cannot_be_negated === true ||
    ability?.is_negatable === false ||
    hasUnconditionalModifier(
      modifiers,
      AST_PROTECTION_MODIFIERS.CANNOT_BE_NEGATED,
      SELF_OR_SIDE_MODIFIER_SCOPES,
    );
  const sideCannotBeInterrupted = hasUnconditionalModifier(
    modifiers,
    AST_PROTECTION_MODIFIERS.CANNOT_BE_INTERRUPTED,
    SIDE_ONLY_MODIFIER_SCOPES,
  );
  const sideCannotBeNegated = hasUnconditionalModifier(
    modifiers,
    AST_PROTECTION_MODIFIERS.CANNOT_BE_NEGATED,
    SIDE_ONLY_MODIFIER_SCOPES,
  );

  return {
    templateId,
    side,
    abilityId,
    activationMode: String(ability?.activation_mode || "").toLowerCase(),
    isOptional: Boolean(ability?.is_optional),
    isStar: detectStarAbility(ability, abilityId),
    choiceGroup: String(ability?.choice_group || ""),
    triggerEvents: normalizeStringList(ability?.trigger_event),
    conditions: Array.isArray(ability?.conditions) ? ability.conditions : [],
    modifiers,
    cannotBeInterrupted,
    cannotBeNegated,
    sideCannotBeInterrupted,
    sideCannotBeNegated,
    costs,
    effects,
    orderedSteps: [...costs, ...effects],
  };
}

function findCardInState(state, cardId) {
  if (!state || !cardId) return null;
  for (const card of Array.from(state.battlefield || [])) {
    if (card?.id === cardId) return card;
  }
  for (const card of Array.from(state.revealedCards || [])) {
    if (card?.id === cardId) return card;
  }
  if (state.players) {
    const players = typeof state.players.values === "function"
      ? Array.from(state.players.values())
      : Object.values(state.players);
    for (const player of players) {
      if (!player) continue;
      for (const zone of SEARCHABLE_CARD_ZONES) {
        for (const card of Array.from(player[zone] || [])) {
          if (card?.id === cardId) return card;
        }
      }
    }
  }
  return null;
}

function doesEffectMatchZone(effect, targetZone) {
  if (!targetZone || !effect?.scopes?.length) return false;
  const zoneLower = String(targetZone).toLowerCase();
  return effect.scopes.some((s) => s === zoneLower || s.startsWith(zoneLower) || zoneLower.startsWith(s));
}

/**
 * Loads `shared/cards_logic.json` once at runtime and indexes AST abilities,
 * action types, polarity, and static stat modifiers by template ID and ability ID.
 */
export class AstMetadataLookup {
  /**
   * @param {{ filePath?: string, rawData?: Record<string, object> | null, logger?: object | null }} [options={}]
   */
  constructor(options = {}) {
    this.filePath = options.filePath || DEFAULT_CARDS_LOGIC_PATH;
    this.logger = options.logger || null;
    this.byTemplateId = new Map();
    this.byAbilityId = new Map();

    const data = options.rawData !== undefined && options.rawData !== null
      ? options.rawData
      : this._loadFile(this.filePath);
    this._indexCatalog(data);
  }

  /**
   * Strips server-appended multi-pile `__scope_<zone>` suffix from an ability ID.
   *
   * @param {string} abilityId Raw ability identifier.
   * @returns {{ baseAbilityId: string, expandedScope: string }} Normalized ID and extracted scope.
   */
  static stripScopeSuffix(abilityId) {
    const raw = String(abilityId || "");
    const match = raw.match(/^(.*)__scope_(.+)$/);
    if (!match) return { baseAbilityId: raw, expandedScope: "" };
    return { baseAbilityId: match[1], expandedScope: match[2].toLowerCase() };
  }

  /**
   * Classifies an AST effect or action name into destructive, support, or neutral polarity.
   *
   * @param {object | string | null | undefined} effectOrAction Normalized effect node or action name.
   * @returns {string} One of `EFFECT_POLARITY`.
   */
  static classifyEffectPolarity(effectOrAction) {
    if (!effectOrAction) return EFFECT_POLARITY.NEUTRAL;
    if (typeof effectOrAction === "string") {
      const action = effectOrAction.toLowerCase();
      if (DESTRUCTIVE_AST_ACTIONS.has(action)) return EFFECT_POLARITY.DESTRUCTIVE;
      if (SUPPORT_AST_ACTIONS.has(action)) return EFFECT_POLARITY.SUPPORT;
      return EFFECT_POLARITY.NEUTRAL;
    }

    const action = String(effectOrAction.action || "").toLowerCase();
    if (action === AST_ACTIONS.MODIFY_STATS) {
      const netDir = (effectOrAction.strengthDir || 0) + (effectOrAction.toughnessDir || 0);
      if (netDir > 0) return EFFECT_POLARITY.SUPPORT;
      if (netDir < 0) return EFFECT_POLARITY.DESTRUCTIVE;
      return EFFECT_POLARITY.NEUTRAL;
    }
    if (DESTRUCTIVE_AST_ACTIONS.has(action)) return EFFECT_POLARITY.DESTRUCTIVE;
    if (SUPPORT_AST_ACTIONS.has(action)) return EFFECT_POLARITY.SUPPORT;
    return EFFECT_POLARITY.NEUTRAL;
  }

  /**
   * Retrieves indexed metadata for a card template ID.
   *
   * @param {string | number} templateId Card template ID.
   * @returns {object | null} Indexed card metadata or null.
   */
  getCardMeta(templateId) {
    if (templateId === undefined || templateId === null || templateId === "") return null;
    return this.byTemplateId.get(String(templateId)) || null;
  }

  /**
   * Resolves ability metadata by template ID and/or ability ID (handling `__scope_` suffixes).
   *
   * @param {string | number} templateId Card template ID.
   * @param {string} abilityId Ability identifier.
   * @returns {object | null} Normalized ability metadata or null.
   */
  getAbilityMeta(templateId, abilityId) {
    const { baseAbilityId } = AstMetadataLookup.stripScopeSuffix(abilityId);
    if (!baseAbilityId) return null;

    const cardMeta = this.getCardMeta(templateId);
    if (cardMeta?.abilitiesById.has(baseAbilityId)) {
      return cardMeta.abilitiesById.get(baseAbilityId);
    }

    const globalMatches = this.byAbilityId.get(baseAbilityId);
    return globalMatches && globalMatches.length > 0 ? globalMatches[0] : null;
  }

  /**
   * Checks whether an ability referenced by a Chronicle item or `(templateId, abilityId)`
   * is protected against `interrupt` and/or `negate` via AST flags or side-level modifiers.
   *
   * @param {string | number | object | null | undefined} templateIdOrItem Template ID or Chronicle item.
   * @param {string} [abilityId=""] Ability ID when passing a template ID.
   * @param {object | null} [state=null] Optional RoomState snapshot for cardId-to-templateId fallback.
   * @returns {{ cannotBeInterrupted: boolean, cannotBeNegated: boolean }} Control protection flags.
   */
  getAbilityControlProtection(templateIdOrItem, abilityId = "", state = null) {
    const isItemObj = templateIdOrItem && typeof templateIdOrItem === "object";
    const sourceCard = isItemObj && templateIdOrItem.cardId
      ? findCardInState(state, templateIdOrItem.cardId)
      : null;
    const templateId = String(
      (isItemObj ? templateIdOrItem.templateId : templateIdOrItem) || sourceCard?.templateId || "",
    );
    const rawAbilityId = String((isItemObj ? templateIdOrItem.abilityId : abilityId) || "");

    const ability = this.getAbilityMeta(templateId, rawAbilityId);
    const cardMeta =
      this.getCardMeta(templateId) ||
      (ability?.templateId ? this.getCardMeta(ability.templateId) : null);

    let cannotBeInterrupted = Boolean(ability?.cannotBeInterrupted);
    let cannotBeNegated = Boolean(ability?.cannotBeNegated);

    if (isItemObj) {
      const directSources = [templateIdOrItem, templateIdOrItem.ability].filter(Boolean);
      for (const src of directSources) {
        if (
          src.is_interruptible === false ||
          src.cannot_be_interrupted === true ||
          src.cannotBeInterrupted === true ||
          hasUnconditionalModifier(
            src.modifiers,
            AST_PROTECTION_MODIFIERS.CANNOT_BE_INTERRUPTED,
            SELF_OR_SIDE_MODIFIER_SCOPES,
          )
        ) {
          cannotBeInterrupted = true;
        }
        if (
          src.is_negatable === false ||
          src.cannot_be_negated === true ||
          src.cannotBeNegated === true ||
          hasUnconditionalModifier(
            src.modifiers,
            AST_PROTECTION_MODIFIERS.CANNOT_BE_NEGATED,
            SELF_OR_SIDE_MODIFIER_SCOPES,
          )
        ) {
          cannotBeNegated = true;
        }
      }
    }

    if (sourceCard && CombatClassifier.isDominant(sourceCard)) {
      cannotBeNegated = true;
    }

    if (cardMeta) {
      const activeSide = ability?.side || this._resolveActiveSideKey(cardMeta, sourceCard);
      const sideProt = cardMeta.sideProtections?.[activeSide];
      const sharedProt = cardMeta.sideProtections?.[AST_CARD_SIDES.SHARED];
      if (sideProt?.cannotBeInterrupted || sharedProt?.cannotBeInterrupted) {
        cannotBeInterrupted = true;
      }
      if (sideProt?.cannotBeNegated || sharedProt?.cannotBeNegated) {
        cannotBeNegated = true;
      }

      // When abilityId is absent on the synced ChronicleItem, infer protection from active-side removal abilities.
      if (!ability) {
        const activeAbilities = this.getAbilitiesForCard(
          sourceCard ? { ...sourceCard, templateId } : templateId,
          { includeStatic: false, starOnly: false },
        );
        const removalAbilities = activeAbilities.filter((ab) =>
          ab.effects.some((e) => REMOVAL_AST_ACTIONS.has(e.action)),
        );
        const pool = removalAbilities.length > 0 ? removalAbilities : activeAbilities;
        if (pool.length > 0) {
          if (pool.every((ab) => ab.cannotBeInterrupted)) {
            cannotBeInterrupted = true;
          }
          if (pool.every((ab) => ab.cannotBeNegated)) {
            cannotBeNegated = true;
          }
        }
      }
    }

    return { cannotBeInterrupted, cannotBeNegated };
  }

  /**
   * Returns normalized abilities for the active side (plus shared) of a card or template ID.
   *
   * @param {object | string | number} cardOrTemplateId Card snapshot or template ID.
   * @param {{ includeStatic?: boolean, starOnly?: boolean }} [options={}] Filter flags.
   * @returns {Array<object>} Matching normalized abilities.
   */
  getAbilitiesForCard(cardOrTemplateId, options = {}) {
    const includeStatic = Boolean(options.includeStatic);
    const starOnly = Boolean(options.starOnly);
    const isCardObj = cardOrTemplateId && typeof cardOrTemplateId === "object";
    const templateId = isCardObj ? cardOrTemplateId.templateId : cardOrTemplateId;
    const cardMeta = this.getCardMeta(templateId);
    if (!cardMeta) return [];

    const activeSide = this._resolveActiveSideKey(cardMeta, isCardObj ? cardOrTemplateId : null);
    const sideAbilities = [
      ...(cardMeta.sides.shared || []),
      ...(cardMeta.sides[activeSide] || []),
    ];

    return sideAbilities.filter((ab) => {
      if (!includeStatic && ab.activationMode === AST_ACTIVATION_MODES.STATIC) return false;
      if (starOnly && !ab.isStar) return false;
      if (!starOnly && ab.isStar) return false;
      return true;
    });
  }

  /**
   * Returns non-star effects on `card` whose `relative_filters` require a different alignment
   * relative to the card itself (e.g. *Three Woes*, *Drawn Sword*).
   *
   * @param {object} card Card snapshot.
   * @returns {Array<object>} Matching normalized effect descriptors.
   */
  getDifferentAlignmentEffects(card) {
    const abilities = this.getAbilitiesForCard(card, { includeStatic: false, starOnly: false });
    const matches = [];
    for (const ab of abilities) {
      for (const eff of ab.effects) {
        const filters = Array.isArray(eff.relativeFilters) ? eff.relativeFilters : [];
        const hasDiffAlign = filters.some((rf) => {
          const attr = String(rf?.attribute || "").toLowerCase();
          const rel = String(rf?.relation || "").toLowerCase();
          return attr === "alignment" && (rel === "different" || rel === "!=" || rel === "opposite");
        });
        if (hasDiffAlign) matches.push(eff);
      }
    }
    return matches;
  }

  /**
   * Checks whether `card` has active `cannot_be_negated` protection (Dominant inherent CBN,
   * side-level CBN, all abilities CBN, or text fallback).
   *
   * @param {object | null} card Card snapshot.
   * @returns {boolean} True when the card cannot be negated.
   */
  isCardCannotBeNegated(card) {
    if (!card) return false;
    if (CombatClassifier.isDominant(card)) return true;

    if (card.templateId) {
      const cardMeta = this.getCardMeta(card.templateId);
      if (cardMeta) {
        const activeSide = this._resolveActiveSideKey(cardMeta, card) || AST_CARD_SIDES.TOP;
        if (
          cardMeta.sideProtections?.[activeSide]?.cannotBeNegated ||
          cardMeta.sideProtections?.[AST_CARD_SIDES.SHARED]?.cannotBeNegated
        ) {
          return true;
        }
        const abilities = this.getAbilitiesForCard(card, { includeStatic: true, starOnly: false });
        if (abilities.length > 0) {
          return abilities.every((ab) => ab.cannotBeNegated || ab.sideCannotBeNegated);
        }
        return false;
      }
    }

    return /\bcannot\s+be\s+negated\b/i.test(String(card.SpecialAbility || ""));
  }

  /**
   * Checks whether a card carries the `Territory` class in AST side metadata or card properties.
   *
   * @param {object} card Card snapshot.
   * @returns {boolean} True if the card has Territory class.
   */
  hasTerritoryClass(card) {
    if (!card) return false;
    const rawClasses = card.Classes || card.Class || "";
    if (String(rawClasses).toLowerCase().includes("territory")) {
      return true;
    }
    const cardMeta = this.getCardMeta(card.templateId);
    if (!cardMeta?.sideClasses) return false;
    const activeSide = this._resolveActiveSideKey(cardMeta, card);
    return Boolean(
      cardMeta.sideClasses[activeSide]?.has("territory") ||
        cardMeta.sideClasses[AST_CARD_SIDES.SHARED]?.has("territory"),
    );
  }

  /**
   * Extracts non-static, non-star numeric `modify_stats` effects for a card or template ID.
   *
   * @param {object | string | number} cardOrTemplateId Card snapshot or template ID.
   * @returns {Array<object>} Static stat modifier descriptors.
   */
  getStaticStatModifiers(cardOrTemplateId) {
    const abilities = this.getAbilitiesForCard(cardOrTemplateId, { includeStatic: false, starOnly: false });
    const mods = [];
    for (const ab of abilities) {
      for (const eff of ab.effects) {
        if (eff.action !== AST_ACTIONS.MODIFY_STATS) continue;
        const hasNumeric =
          (eff.strengthMod !== null && eff.strengthMod !== 0) ||
          (eff.toughnessMod !== null && eff.toughnessMod !== 0);
        if (hasNumeric) {
          mods.push(eff);
        }
      }
    }
    return mods;
  }

  /**
   * Summarizes a card's battle-relevant AST capabilities for Enhancement lookahead.
   *
   * @param {object} card Card snapshot.
   * @returns {object} Battle capability profile.
   */
  getCardBattleProfile(card) {
    const abilities = this.getAbilitiesForCard(card, { includeStatic: false, starOnly: false });
    const effects = [];
    const actions = new Set();

    for (const ab of abilities) {
      for (const eff of ab.effects) {
        effects.push(eff);
        if (eff.action) actions.add(eff.action);
      }
    }

    const staticStatMods = this.getStaticStatModifiers(card);
    const hasStrongBattleEffect = effects.some((e) => STRONG_BATTLE_EFFECT_ACTIONS.has(e.action));
    const hasExtraNonCombatValue = effects.some((e) => EXTRA_VALUE_AST_ACTIONS.has(e.action));
    const hasSpecialInitiativeCounter = effects.some((e) =>
      SPECIAL_INITIATIVE_CONTROL_ACTIONS.has(e.action),
    );

    return {
      abilities,
      effects,
      actions,
      staticStatMods,
      hasStrongBattleEffect,
      hasExtraNonCombatValue,
      hasSpecialInitiativeCounter,
    };
  }

  /**
   * Resolves AST action, polarity, effect step, and source card context for an interactive prompt.
   *
   * @param {{ msg?: object, state?: object | null, sessionId?: string }} [params={}] Prompt context inputs.
   * @returns {object} Resolved prompt AST context.
   */
  resolvePromptContext({ msg = {}, state = null } = {}) {
    const chronicleItems = Array.from(state?.effectChronicle?.items || []);
    const chronicleItem =
      (msg.itemId ? chronicleItems.find((i) => i?.id === msg.itemId) : null) ||
      chronicleItems[0] ||
      null;

    const sourceCardId = msg.sourceCardId || msg.cardId || chronicleItem?.cardId || "";
    const sourceCard = findCardInState(state, sourceCardId);
    const templateId = String(
      msg.templateId || chronicleItem?.templateId || sourceCard?.templateId || "",
    );
    const rawAbilityId = String(msg.abilityId || chronicleItem?.abilityId || "");
    const { baseAbilityId, expandedScope } = AstMetadataLookup.stripScopeSuffix(rawAbilityId);

    if (baseAbilityId === BATTLE_RESCUE_SELECTION_ID) {
      return {
        action: AST_ACTIONS.RESCUE,
        polarity: EFFECT_POLARITY.NEUTRAL,
        effect: null,
        ability: null,
        sourceCard,
        chronicleItem,
        templateId,
        isCostStep: false,
        expandedScope,
      };
    }

    if (baseAbilityId === FALLBACK_BAND_ABILITY_ID) {
      const fallbackEffect = {
        action: AST_ACTIONS.BAND,
        polarity: EFFECT_POLARITY.SUPPORT,
        zoneOwner: AST_ZONE_OWNERS.CONTROLLER,
        scopes: [AST_SCOPES.TERRITORY, AST_SCOPES.HAND],
        targetType: "character",
        selectionMode: AST_SELECTION_MODES.MANUAL_CONTROLLER,
        isCost: false,
      };
      return {
        action: AST_ACTIONS.BAND,
        polarity: EFFECT_POLARITY.SUPPORT,
        effect: fallbackEffect,
        ability: null,
        sourceCard,
        chronicleItem,
        templateId,
        isCostStep: false,
        expandedScope,
      };
    }

    let ability = this.getAbilityMeta(templateId, rawAbilityId);
    if (!ability && templateId) {
      const candidates = this.getAbilitiesForCard(
        sourceCard ? { ...sourceCard, templateId } : templateId,
        { includeStatic: false, starOnly: false },
      );
      ability = candidates[0] || null;
    }

    let effect = null;
    if (ability && ability.orderedSteps.length > 0) {
      const stepIdx = typeof chronicleItem?.effectStepIndex === "number"
        ? chronicleItem.effectStepIndex
        : -1;
      if (stepIdx >= 0 && stepIdx < ability.orderedSteps.length) {
        effect = ability.orderedSteps[stepIdx];
      } else {
        effect =
          ability.orderedSteps.find(
            (e) => MANUAL_SELECTION_MODES.has(e.selectionMode) && doesEffectMatchZone(e, msg.targetZone),
          ) ||
          (msg.targetType === "pile"
            ? ability.orderedSteps.find(
                (e) =>
                  e.zoneOwner === AST_ZONE_OWNERS.EITHER &&
                  doesEffectMatchZone(e, msg.targetZone),
              )
            : null) ||
          ability.orderedSteps.find((e) => MANUAL_SELECTION_MODES.has(e.selectionMode)) ||
          ability.orderedSteps[0];
      }
    }

    const action = effect?.action || String(msg.action || "").toLowerCase();
    const polarity = effect?.polarity || AstMetadataLookup.classifyEffectPolarity(action);

    return {
      action,
      polarity,
      effect,
      ability,
      sourceCard,
      chronicleItem,
      templateId,
      isCostStep: Boolean(effect?.isCost),
      expandedScope,
    };
  }

  /** @private */
  _loadFile(filePath) {
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      return JSON.parse(raw);
    } catch (err) {
      this.logger?.warn?.(`[AstMetadataLookup] Failed to load '${filePath}': ${err?.message || err}`);
      return {};
    }
  }

  /** @private */
  _indexCatalog(data) {
    if (!data || typeof data !== "object") return;
    for (const [templateId, cardEntry] of Object.entries(data)) {
      if (!cardEntry || typeof cardEntry !== "object") continue;
      const sides = cardEntry.sides || {};
      const sideMap = {
        [AST_CARD_SIDES.TOP]: [],
        [AST_CARD_SIDES.BOTTOM]: [],
        [AST_CARD_SIDES.SHARED]: [],
      };
      const sideProtections = {
        [AST_CARD_SIDES.TOP]: { cannotBeInterrupted: false, cannotBeNegated: false },
        [AST_CARD_SIDES.BOTTOM]: { cannotBeInterrupted: false, cannotBeNegated: false },
        [AST_CARD_SIDES.SHARED]: { cannotBeInterrupted: false, cannotBeNegated: false },
      };
      const sideClasses = {
        [AST_CARD_SIDES.TOP]: new Set(),
        [AST_CARD_SIDES.BOTTOM]: new Set(),
        [AST_CARD_SIDES.SHARED]: new Set(),
      };
      const sideModifiers = {
        [AST_CARD_SIDES.TOP]: [],
        [AST_CARD_SIDES.BOTTOM]: [],
        [AST_CARD_SIDES.SHARED]: [],
      };
      const abilitiesById = new Map();

      for (const sideKey of [AST_CARD_SIDES.TOP, AST_CARD_SIDES.BOTTOM, AST_CARD_SIDES.SHARED]) {
        const rawSideClasses = normalizeStringList(sides[sideKey]?.classes);
        for (const cls of rawSideClasses) sideClasses[sideKey].add(cls);
        const rawSideModifiers = Array.isArray(sides[sideKey]?.modifiers) ? sides[sideKey].modifiers : [];
        sideModifiers[sideKey] = rawSideModifiers;
        if (
          hasUnconditionalModifier(
            rawSideModifiers,
            AST_PROTECTION_MODIFIERS.CANNOT_BE_INTERRUPTED,
            SELF_OR_SIDE_MODIFIER_SCOPES,
          )
        ) {
          sideProtections[sideKey].cannotBeInterrupted = true;
        }
        if (
          hasUnconditionalModifier(
            rawSideModifiers,
            AST_PROTECTION_MODIFIERS.CANNOT_BE_NEGATED,
            SELF_OR_SIDE_MODIFIER_SCOPES,
          )
        ) {
          sideProtections[sideKey].cannotBeNegated = true;
        }

        const rawList = Array.isArray(sides[sideKey]?.abilities) ? sides[sideKey].abilities : [];
        for (const rawAbility of rawList) {
          const norm = normalizeAbility(rawAbility, templateId, sideKey);
          sideMap[sideKey].push(norm);
          if (norm.sideCannotBeInterrupted) {
            sideProtections[sideKey].cannotBeInterrupted = true;
          }
          if (norm.sideCannotBeNegated) {
            sideProtections[sideKey].cannotBeNegated = true;
          }
          if (norm.abilityId) {
            if (!abilitiesById.has(norm.abilityId)) {
              abilitiesById.set(norm.abilityId, norm);
            }
            if (!this.byAbilityId.has(norm.abilityId)) {
              this.byAbilityId.set(norm.abilityId, []);
            }
            this.byAbilityId.get(norm.abilityId).push(norm);
          }
        }
      }

      this.byTemplateId.set(String(templateId), {
        templateId: String(templateId),
        hasBottom: Boolean(sides.bottom),
        bottomAlignment: String(sides.bottom?.alignment || "").toLowerCase(),
        sides: sideMap,
        sideProtections,
        sideClasses,
        sideModifiers,
        abilitiesById,
      });
    }
  }

  /** @private */
  _resolveActiveSideKey(cardMeta, card) {
    if (!cardMeta.hasBottom) {
      return cardMeta.sides.top.length > 0 ? AST_CARD_SIDES.TOP : AST_CARD_SIDES.SHARED;
    }
    if (card?.isFlipped) return AST_CARD_SIDES.BOTTOM;
    const align = String(card?.inGameAlignment || "").toLowerCase();
    if (align && cardMeta.bottomAlignment && align === cardMeta.bottomAlignment) {
      return AST_CARD_SIDES.BOTTOM;
    }
    return AST_CARD_SIDES.TOP;
  }
}

/**
 * Returns the lazily initialized default `AstMetadataLookup` singleton.
 *
 * @returns {AstMetadataLookup} Shared metadata lookup instance.
 */
export function getDefaultAstMetadataLookup() {
  if (!defaultLookupInstance) {
    defaultLookupInstance = new AstMetadataLookup();
  }
  return defaultLookupInstance;
}

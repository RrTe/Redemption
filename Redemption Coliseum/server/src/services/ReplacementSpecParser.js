// server/src/services/ReplacementSpecParser.js
const {
  AST_ACTIONS,
  AST_SCOPES,
  AST_SELECTION_MODES,
  AST_ALIGNMENTS,
  AST_ZONE_OWNERS,
} = require("../../../shared/astConstants");

const ACTION_ALIASES = Object.freeze({
  underdeck: AST_ACTIONS.UNDERDECK,
  topdeck: AST_ACTIONS.TOPDECK,
  discard: AST_ACTIONS.DISCARD,
  banish: AST_ACTIONS.BANISH,
  bounce: AST_ACTIONS.BOUNCE,
  withdraw: AST_ACTIONS.WITHDRAW,
  reserve: AST_ACTIONS.RESERVE,
  "set-aside": AST_ACTIONS.SET_ASIDE,
  "set aside": AST_ACTIONS.SET_ASIDE,
  set_aside: AST_ACTIONS.SET_ASIDE,
  capture: AST_ACTIONS.CAPTURE,
  reveal: AST_ACTIONS.REVEAL,
  place: AST_ACTIONS.PLACE,
  take: AST_ACTIONS.TAKE,
});

const ACTION_DESTINATIONS = Object.freeze({
  [AST_ACTIONS.UNDERDECK]: { destination: "deck", destination_position: "bottom" },
  [AST_ACTIONS.TOPDECK]: { destination: "deck", destination_position: "top" },
  [AST_ACTIONS.BOUNCE]: { destination: "hand" },
  [AST_ACTIONS.DISCARD]: { destination: "discard_pile" },
  [AST_ACTIONS.BANISH]: { destination: "banish_pile" },
  [AST_ACTIONS.RESERVE]: { destination: "reserve_pile" },
  [AST_ACTIONS.SET_ASIDE]: { destination: "set_aside" },
  [AST_ACTIONS.WITHDRAW]: { destination: "territory" },
  [AST_ACTIONS.CAPTURE]: { destination: "land_of_bondage" },
});

const SCOPE_ALIASES = Object.freeze({
  hand: AST_SCOPES.HAND,
  territory: AST_SCOPES.TERRITORY,
  battle: AST_SCOPES.BATTLE,
  battlefield: AST_SCOPES.BATTLE,
  "in play": AST_SCOPES.IN_PLAY,
  in_play: AST_SCOPES.IN_PLAY,
  deck: AST_SCOPES.DECK,
  discard: AST_SCOPES.DISCARD_PILE,
  "discard pile": AST_SCOPES.DISCARD_PILE,
  discard_pile: AST_SCOPES.DISCARD_PILE,
  reserve: AST_SCOPES.RESERVE_PILE,
  "reserve pile": AST_SCOPES.RESERVE_PILE,
  reserve_pile: AST_SCOPES.RESERVE_PILE,
  banish: AST_SCOPES.BANISH_PILE,
  "banish pile": AST_SCOPES.BANISH_PILE,
  banish_pile: AST_SCOPES.BANISH_PILE,
  "set aside": AST_SCOPES.SET_ASIDE,
  "set-aside": AST_SCOPES.SET_ASIDE,
  set_aside: AST_SCOPES.SET_ASIDE,
});

const TARGET_TYPE_ALIASES = Object.freeze({
  "evil character": "evil_character",
  "evil characters": "evil_character",
  "lost soul": "lost_soul",
  "lost souls": "lost_soul",
  hero: "hero",
  heroes: "hero",
  character: "character",
  characters: "character",
  enhancement: "enhancement",
  enhancements: "enhancement",
  artifact: "artifact",
  artifacts: "artifact",
  fortress: "fortress",
  fortresses: "fortress",
  site: "site",
  sites: "site",
  covenant: "covenant",
  covenants: "covenant",
  curse: "curse",
  curses: "curse",
  dominant: "dominant",
  dominants: "dominant",
  card: "card",
  cards: "card",
});

const WORD_COUNTS = Object.freeze({
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
});

const ACTION_EVENT_NORMALIZATION = Object.freeze({
  discarded: AST_ACTIONS.DISCARD,
  banished: AST_ACTIONS.BANISH,
  bounced: AST_ACTIONS.BOUNCE,
  captured: AST_ACTIONS.CAPTURE,
  underdecked: AST_ACTIONS.UNDERDECK,
  topdecked: AST_ACTIONS.TOPDECK,
  reserved: AST_ACTIONS.RESERVE,
  withdrawn: AST_ACTIONS.WITHDRAW,
  defeated: "defeat",
});

/**
 * Pure parser normalizing structured `replacement_params` / `replacement_effects`
 * and strict text-based `{ trigger_event, replace_with_action }` specs attached
 * to AST `instead` modifiers.
 */
class ReplacementSpecParser {
  /**
   * Returns true if a modifier object or string represents an `instead` modifier.
   *
   * @param {object|string} modifier AST modifier node.
   * @returns {boolean} True when modifier type is `instead`.
   */
  static isInsteadModifier(modifier) {
    const raw = typeof modifier === "string" ? modifier : (modifier?.modifier_type || modifier?.type || "");
    return String(raw).trim().toLowerCase() === "instead";
  }

  /**
   * Extracts normalized executable replacement specs from an ability's `instead` modifiers.
   *
   * @param {object|null} ability AST ability definition.
   * @param {object} [context={}] Optional `{ originalAction }` context for no-op filtering.
   * @returns {Array<object>} Normalized replacement specifications.
   */
  static extractSpecs(ability, context = {}) {
    if (!Array.isArray(ability?.modifiers) || ability.modifiers.length === 0) return [];
    const specs = [];
    for (const mod of ability.modifiers) {
      if (!this.isInsteadModifier(mod) || !mod || typeof mod !== "object") continue;
      const rawEntries = [];
      if (Array.isArray(mod.replacement_effects)) {
        rawEntries.push(...mod.replacement_effects);
      } else if (mod.replacement_effects && typeof mod.replacement_effects === "object") {
        rawEntries.push(mod.replacement_effects);
      }
      if (Array.isArray(mod.replacement_params)) {
        rawEntries.push(...mod.replacement_params);
      } else if (mod.replacement_params && typeof mod.replacement_params === "object") {
        rawEntries.push(mod.replacement_params);
      }
      for (let i = 0; i < rawEntries.length; i++) {
        const parsed = this.parseSpec(rawEntries[i], {
          ...context,
          ability,
          specIndex: i,
        });
        if (parsed) specs.push(parsed);
      }
    }
    return specs;
  }

  /**
   * Parses a single structured or text-based replacement specification.
   *
   * @param {object} raw Raw replacement entry from `replacement_params` or `replacement_effects`.
   * @param {object} [context={}] Optional `{ ability, originalAction, specIndex }`.
   * @returns {object|null} Normalized spec or null if unsupported/no-op.
   */
  static parseSpec(raw, context = {}) {
    if (!raw || typeof raw !== "object") return null;

    const triggerInfo = this.parseTriggerEvent(raw.trigger_event || raw.trigger || "");
    const conditions = this._normalizeConditions(raw);
    const hasStructuredEffect = Boolean(
      (Array.isArray(raw.effects) && raw.effects.length > 0) ||
      (raw.effect && typeof raw.effect === "object" && raw.effect.action) ||
      (raw.action && ACTION_ALIASES[String(raw.action).trim().toLowerCase()])
    );

    if (hasStructuredEffect) {
      const effects = Array.isArray(raw.effects) && raw.effects.length > 0
        ? raw.effects.map((e) => this._withDefaultDestination(e))
        : [
            raw.effect
              ? this._withDefaultDestination(raw.effect)
              : this._withDefaultDestination({
                  action: ACTION_ALIASES[String(raw.action).trim().toLowerCase()],
                  ...(raw.destination ? { destination: raw.destination } : {}),
                  ...(raw.destination_position ? { destination_position: raw.destination_position } : {}),
                  ...(raw.target ? { target: raw.target } : {}),
                }),
          ];
      const primaryEffect = effects[0];
      const actorRole = this._normalizeActorRole(
        raw.actor_role || raw.actor || raw.by || raw.replacement_actor,
        primaryEffect?.target
      );
      return {
        kind: "structured",
        specIndex: context.specIndex || 0,
        trigger: triggerInfo,
        effects,
        conditions,
        actorRole,
        isOptional: Boolean(raw.is_optional ?? false),
        replaceOriginalTarget: this._isOriginalTargetEffect(primaryEffect),
        rawTriggerEvent: raw.trigger_event || "",
        rawReplaceWithAction: raw.replace_with_action || primaryEffect?.action || "",
      };
    }

    if (typeof raw.replace_with_action !== "string" || !raw.replace_with_action.trim()) {
      return null;
    }

    const parsedAction = this.parseActionPhrase(raw.replace_with_action);
    if (!parsedAction) return null;

    // Prevent self-ability immediate no-ops where the replacement repeats the primary action on the same target/zone
    const originalAction = this._normalizeActionToken(context.originalAction || "");
    if (
      parsedAction.replaceOriginalTarget &&
      originalAction &&
      parsedAction.effect.action === originalAction
    ) {
      return null;
    }

    return {
      kind: "text",
      specIndex: context.specIndex || 0,
      trigger: triggerInfo,
      effects: [parsedAction.effect],
      conditions,
      actorRole: parsedAction.actorRole,
      isOptional: parsedAction.isOptional,
      replaceOriginalTarget: parsedAction.replaceOriginalTarget,
      rawTriggerEvent: raw.trigger_event || "",
      rawReplaceWithAction: raw.replace_with_action,
    };
  }

  /**
   * Parses a trigger event string (token or simple phrase such as
   * `"underdeck a Hero in a territory"`).
   *
   * @param {string|string[]} rawTrigger Trigger event string or array.
   * @returns {object|null} Normalized trigger descriptor or null if unparseable.
   */
  static parseTriggerEvent(rawTrigger) {
    if (Array.isArray(rawTrigger)) {
      const normalized = rawTrigger
        .map((t) => this.parseTriggerEvent(t))
        .filter(Boolean);
      if (normalized.length === 0) return null;
      return {
        raw: rawTrigger.join(","),
        actions: [...new Set(normalized.flatMap((n) => n.actions || []))],
        eventTokens: [...new Set(normalized.flatMap((n) => n.eventTokens || []))],
        targetType: normalized[0].targetType || "",
        alignment: normalized[0].alignment || "",
        scope: normalized[0].scope || [],
      };
    }

    const text = String(rawTrigger || "").trim();
    if (!text) return null;
    const lower = text.toLowerCase();

    // Token form (e.g. "on_reserve", "would_be_discarded", "on_discard_hero", "discard")
    if (!lower.includes(" ")) {
      const stripped = lower.replace(/^(?:would_be_|on_)/, "");
      const parts = stripped.split("_").filter(Boolean);
      const actToken = this._normalizeActionToken(parts[0]);
      let targetType = "";
      if (parts.length > 1) {
        const rest = parts.slice(1).join("_");
        targetType = TARGET_TYPE_ALIASES[rest.replace(/_/g, " ")] || "";
      }
      if (!actToken && !lower.startsWith("would_be_")) {
        return { raw: text, eventTokens: [lower], actions: [], targetType: "", alignment: "", scope: [] };
      }
      return {
        raw: text,
        eventTokens: [lower],
        actions: actToken ? [actToken] : [],
        targetType,
        alignment: "",
        scope: [],
      };
    }

    // Phrase form: "<action> [a|an|the|all] [<alignment>] [<target_type>] [in|from [a|the] <zone>]"
    const phraseMatch = lower.match(/^([a-z-]+(?:\s+aside)?)\s+(.+)$/);
    if (!phraseMatch) return null;
    const triggerAction = this._normalizeActionToken(phraseMatch[1]);
    if (!triggerAction) return null;

    let remainder = phraseMatch[2].trim();
    let scope = [];
    const scopeMatch = remainder.match(/\s+(?:in|from)\s+(?:the\s+|a\s+|an\s+|their\s+|its\s+owner's\s+)?([a-z_ -]+)$/);
    if (scopeMatch) {
      const mappedScope = SCOPE_ALIASES[scopeMatch[1].trim()];
      if (!mappedScope) return null;
      scope = [mappedScope];
      remainder = remainder.slice(0, scopeMatch.index).trim();
    }

    const targetSpec = this._parseTargetPhrase(remainder);
    if (!targetSpec) return null;

    return {
      raw: text,
      eventTokens: [lower],
      actions: [triggerAction],
      targetType: targetSpec.targetType,
      alignment: targetSpec.alignment,
      scope,
    };
  }

  /**
   * Parses a strict English replacement action phrase into a normalized AST effect.
   *
   * Supported shapes:
   * - Single action word: `"underdeck"`, `"set-aside"`, `"reserve"`
   * - Targeted clause: `"underdeck a good card from hand by Hero's owner"`
   * - Optional/mandatory prefix: `"you may topdeck it"`, `"they must underdeck a good card from hand"`
   *
   * Returns null if any unrecognized words remain (prevents mis-parsing named card titles).
   *
   * @param {string} rawAction Raw `replace_with_action` text.
   * @returns {{ effect: object, actorRole: string, isOptional: boolean, replaceOriginalTarget: boolean }|null}
   */
  static parseActionPhrase(rawAction) {
    let text = String(rawAction || "").trim();
    if (!text) return null;

    let isOptional = false;
    let actorRole = "";
    const prefixMatch = text.match(/^(you|opponent|the\s+opponent|owner|they)\s+(may|must)\s+(.+)$/i);
    if (prefixMatch) {
      const subject = prefixMatch[1].toLowerCase().replace(/^the\s+/, "");
      isOptional = prefixMatch[2].toLowerCase() === "may";
      if (subject === "owner" || subject === "they") actorRole = "target_owner";
      else if (subject === "opponent") actorRole = "opponent";
      else actorRole = "controller";
      text = prefixMatch[3].trim();
    }

    const lower = text.toLowerCase();

    // Simple single-verb form (replaces action on the original target card)
    const singleAction = this._normalizeActionToken(lower);
    if (singleAction && !lower.includes(" ")) {
      return {
        effect: this._withDefaultDestination({
          action: singleAction,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            count: { fixed_value: 1 },
          },
        }),
        actorRole: actorRole || "controller",
        isOptional,
        replaceOriginalTarget: true,
      };
    }

    // Handle trailing "by ..." clause
    let body = lower;
    const byMatch = body.match(/\s+by\s+(.+)$/);
    if (byMatch) {
      const actorPhrase = byMatch[1].trim();
      if (/^(?:(?:the|that|a|its)\s+)?(?:[a-z]+'s\s+)?owner$/.test(actorPhrase)) {
        actorRole = "target_owner";
      } else if (/^(?:the\s+)?opponent$/.test(actorPhrase)) {
        actorRole = "opponent";
      } else if (/^(?:you|(?:the\s+)?controller)$/.test(actorPhrase)) {
        actorRole = "controller";
      } else {
        return null;
      }
      body = body.slice(0, byMatch.index).trim();
    }

    // Extract leading action verb
    const verbMatch = body.match(/^(set[- ]aside|[a-z-]+)\s+(.+)$/);
    if (!verbMatch) return null;
    const action = this._normalizeActionToken(verbMatch[1]);
    if (!action) return null;
    let remainder = verbMatch[2].trim();

    // Extract optional "from <zone>" or "in <zone>" clause
    let scope = [];
    const scopeMatch = remainder.match(/\s+(?:from|in)\s+(?:the\s+|a\s+|an\s+|their\s+|its\s+owner's\s+|your\s+)?([a-z_ -]+)$/);
    if (scopeMatch) {
      const mappedScope = SCOPE_ALIASES[scopeMatch[1].trim()];
      if (!mappedScope) return null;
      scope = [mappedScope];
      remainder = remainder.slice(0, scopeMatch.index).trim();
    }

    // Original-target self reference: e.g. "you may topdeck it"
    if (remainder === "it" || remainder === "that card") {
      return {
        effect: this._withDefaultDestination({
          action,
          target: {
            selection_mode: AST_SELECTION_MODES.AUTOMATIC_ALL,
            count: { fixed_value: 1 },
          },
        }),
        actorRole: actorRole || "controller",
        isOptional,
        replaceOriginalTarget: true,
      };
    }

    const parsedTarget = this._parseTargetPhrase(remainder);
    if (!parsedTarget) return null;

    if (!actorRole) {
      actorRole = "controller";
    }

    const isAll = parsedTarget.isAll;
    const targetDef = {
      selection_mode: isAll
        ? AST_SELECTION_MODES.AUTOMATIC_ALL
        : (actorRole === "target_owner" || actorRole === "opponent"
            ? AST_SELECTION_MODES.MANUAL_OPPONENT
            : AST_SELECTION_MODES.MANUAL_CONTROLLER),
      zone_owner: actorRole === "target_owner"
        ? AST_ZONE_OWNERS.CONTROLLER
        : (actorRole === "opponent" ? AST_ZONE_OWNERS.OPPONENT : AST_ZONE_OWNERS.CONTROLLER),
      scope: scope.length > 0 ? scope : [AST_SCOPES.IN_PLAY],
      target_type: parsedTarget.targetType || "card",
      ...(parsedTarget.alignment ? { alignment: parsedTarget.alignment } : {}),
      count: isAll
        ? { min_value: 1, max_value: 99 }
        : { fixed_value: parsedTarget.count },
    };

    return {
      effect: this._withDefaultDestination({
        action,
        target: targetDef,
      }),
      actorRole,
      isOptional,
      replaceOriginalTarget: false,
    };
  }

  /**
   * Checks whether a parsed trigger descriptor matches the currently intercepted target and action.
   *
   * @param {object|null} trigger Parsed trigger descriptor from `parseTriggerEvent`.
   * @param {object} context `{ card, owner, originalAction, eventSet, matchesTargetTypeFn }`.
   * @returns {boolean} True when trigger matches.
   */
  static matchesTrigger(trigger, { card, originalAction, eventSet, matchesTargetTypeFn } = {}) {
    if (!trigger) return false;
    const normAction = this._normalizeActionToken(originalAction || "");

    const eventMatch =
      (trigger.actions?.length > 0 && normAction && trigger.actions.includes(normAction)) ||
      (eventSet && trigger.eventTokens?.some((ev) => eventSet.has(ev)));
    if (!eventMatch) return false;

    if (trigger.targetType && card && typeof matchesTargetTypeFn === "function") {
      if (!matchesTargetTypeFn(card, trigger.targetType, card.inGameType || card.Type || "")) {
        return false;
      }
    }

    if (trigger.alignment && card) {
      const cardAlign = String(card.inGameAlignment || card.Alignment || "").toLowerCase();
      if (cardAlign && !cardAlign.includes(trigger.alignment)) return false;
    }

    if (Array.isArray(trigger.scope) && trigger.scope.length > 0 && card?.zone) {
      const inPlay = card.zone === "territory" || card.zone === "battlefield" || card.zone === "artifact";
      const scopeMatch = trigger.scope.some((sc) => {
        if (sc === AST_SCOPES.IN_PLAY) return inPlay;
        if (sc === AST_SCOPES.BATTLE) return card.zone === "battlefield";
        return card.zone === sc;
      });
      if (!scopeMatch) return false;
    }

    return true;
  }

  /** @private */
  static _parseTargetPhrase(phrase) {
    let tokens = String(phrase || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;

    let count = 1;
    let isAll = false;
    let alignment = "";

    const first = tokens[0];
    if (first === "all" || first === "each") {
      isAll = true;
      tokens.shift();
    } else if (first === "the") {
      tokens.shift();
    } else if (/^\d+$/.test(first)) {
      count = Math.max(1, parseInt(first, 10));
      tokens.shift();
    } else if (Object.prototype.hasOwnProperty.call(WORD_COUNTS, first)) {
      count = WORD_COUNTS[first];
      tokens.shift();
    }

    if (tokens.length === 0) return null;

    if (
      tokens[0] === AST_ALIGNMENTS.GOOD ||
      tokens[0] === AST_ALIGNMENTS.EVIL ||
      tokens[0] === AST_ALIGNMENTS.NEUTRAL
    ) {
      alignment = tokens.shift();
    }

    if (tokens.length === 0) {
      return { count, isAll, alignment, targetType: "card" };
    }

    const typePhrase = tokens.join(" ");
    const targetType = TARGET_TYPE_ALIASES[typePhrase];
    if (!targetType) return null;

    return { count, isAll, alignment, targetType };
  }

  /** @private */
  static _normalizeActionToken(raw) {
    const token = String(raw || "").trim().toLowerCase().replace(/_/g, " ");
    if (!token) return "";
    if (ACTION_ALIASES[token]) return ACTION_ALIASES[token];
    if (ACTION_EVENT_NORMALIZATION[token]) return ACTION_EVENT_NORMALIZATION[token];
    const hyphen = token.replace(/\s+/g, "-");
    if (ACTION_ALIASES[hyphen]) return ACTION_ALIASES[hyphen];
    return "";
  }

  /** @private */
  static _normalizeActorRole(rawRole, targetDef) {
    const role = String(rawRole || "").trim().toLowerCase();
    if (role === "target_owner" || role === "owner" || role === "hero_owner" || role === "target's owner") {
      return "target_owner";
    }
    if (role === "opponent") return "opponent";
    if (role === "controller" || role === "self" || role === "acting_player") return "controller";
    if (targetDef?.selection_mode === AST_SELECTION_MODES.MANUAL_OPPONENT) return "target_owner";
    return "controller";
  }

  /** @private */
  static _normalizeConditions(raw) {
    if (Array.isArray(raw.conditions)) return raw.conditions;
    if (raw.condition && typeof raw.condition === "object") return [raw.condition];
    return [];
  }

  /** @private */
  static _isOriginalTargetEffect(effect) {
    const target = effect?.target;
    if (!target) return true;
    return target.selection_mode === AST_SELECTION_MODES.AUTOMATIC_SELF;
  }

  /** @private */
  static _withDefaultDestination(effect) {
    if (!effect || typeof effect !== "object") return effect;
    const defaults = ACTION_DESTINATIONS[effect.action];
    if (!defaults) return { ...effect };
    return {
      ...defaults,
      ...effect,
    };
  }
}

module.exports = { ReplacementSpecParser };

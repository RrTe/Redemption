const { AST_ACTIONS } = require("../../shared/astConstants");
const {
  AbilityModifierService,
  ABILITY_MODIFIER_TYPES,
  MODIFIER_BLOCK_REASONS,
} = require("../../shared/rules/AbilityModifierService");
const { SpecialTargetingRules } = require("../src/ast/SpecialTargetingRules");

describe("AbilityModifierService — CBI / CBN / Dominant / Self-Negate / Protection", () => {
  const mkCard = (overrides = {}) => ({
    id: "card-1",
    Name: "Test Card",
    Type: "Evil Enhancement",
    Alignment: "Evil",
    controllerId: "p2",
    ownerId: "p2",
    zone: "battlefield",
    ...overrides,
  });

  const goodSource = mkCard({
    id: "src-1",
    Name: "Good Negate",
    Type: "Good Enhancement",
    Alignment: "Good",
    controllerId: "p1",
    ownerId: "p1",
  });

  test("registers AST_ACTIONS.INTERRUPT in shared constants and SpecialTargetingRules", () => {
    expect(AST_ACTIONS.INTERRUPT).toBe("interrupt");
    expect(SpecialTargetingRules.IN_PLAY_OR_SET_ASIDE_ACTIONS.has(AST_ACTIONS.INTERRUPT)).toBe(true);
    expect(SpecialTargetingRules.IN_PLAY_OR_SET_ASIDE_ACTIONS.has(AST_ACTIONS.NEGATE)).toBe(true);
  });

  test("Dominants are inherently CBN: targetable, but unaffected by both interrupt and negate", () => {
    const dominant = mkCard({ id: "dom-1", Type: "Dominant", IsDominant: true, Alignment: "Evil" });

    for (const actionType of [AST_ACTIONS.NEGATE, AST_ACTIONS.INTERRUPT]) {
      const res = AbilityModifierService.canAffectAbility({
        sourceCard: goodSource,
        targetCard: dominant,
        targetAbility: { ability_id: "ab-1" },
        actionType,
      });
      expect(res).toEqual({
        affected: false,
        targetable: true,
        reason: MODIFIER_BLOCK_REASONS.DOMINANT_CBN,
      });
    }
  });

  test("Cannot be Negated blocks interrupt and negate regardless of play order, while remaining targetable", () => {
    const targetCard = mkCard({ id: "cbn-1" });
    const cbnAbility = {
      ability_id: "ab-cbn",
      modifiers: [{ modifier_type: ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED, applies_to: "this_ability" }],
    };

    // Even when ongoing negate was played BEFORE the CBN card (sourcePlayedAtSeq < targetPlayedAtSeq)
    const negateBefore = AbilityModifierService.canAffectAbility({
      sourceCard: goodSource,
      targetCard,
      targetAbility: cbnAbility,
      actionType: AST_ACTIONS.NEGATE,
      sourcePlayedAtSeq: 1,
      targetPlayedAtSeq: 5,
    });
    expect(negateBefore.affected).toBe(false);
    expect(negateBefore.targetable).toBe(true);
    expect(negateBefore.reason).toBe(MODIFIER_BLOCK_REASONS.CANNOT_BE_NEGATED);

    const interruptAfter = AbilityModifierService.canAffectAbility({
      sourceCard: goodSource,
      targetCard,
      targetAbility: { ability_id: "ab-flag", is_negatable: false },
      actionType: AST_ACTIONS.INTERRUPT,
      sourcePlayedAtSeq: 10,
      targetPlayedAtSeq: 5,
    });
    expect(interruptAfter.affected).toBe(false);
    expect(interruptAfter.targetable).toBe(true);
    expect(interruptAfter.reason).toBe(MODIFIER_BLOCK_REASONS.CANNOT_BE_NEGATED);
  });

  test("Cannot be Interrupted blocks interrupt/negate activated AFTER card play, but NOT an active negate played BEFORE", () => {
    const targetCard = mkCard({ id: "cbi-1" });
    const cbiAbility = {
      ability_id: "ab-cbi",
      modifiers: [{ modifier_type: ABILITY_MODIFIER_TYPES.CANNOT_BE_INTERRUPTED, applies_to: "this_ability" }],
    };

    const afterNegate = AbilityModifierService.canAffectAbility({
      sourceCard: goodSource,
      targetCard,
      targetAbility: cbiAbility,
      actionType: AST_ACTIONS.NEGATE,
      sourcePlayedAtSeq: 8,
      targetPlayedAtSeq: 4,
    });
    expect(afterNegate.affected).toBe(false);
    expect(afterNegate.targetable).toBe(true);
    expect(afterNegate.reason).toBe(MODIFIER_BLOCK_REASONS.CANNOT_BE_INTERRUPTED);

    const afterInterrupt = AbilityModifierService.canAffectAbility({
      sourceCard: goodSource,
      targetCard,
      targetAbility: cbiAbility,
      actionType: AST_ACTIONS.INTERRUPT,
      sourcePlayedAtSeq: 8,
      targetPlayedAtSeq: 4,
    });
    expect(afterInterrupt.affected).toBe(false);
    expect(afterInterrupt.reason).toBe(MODIFIER_BLOCK_REASONS.CANNOT_BE_INTERRUPTED);

    // Pre-existing ongoing negate activated BEFORE the CBI card was played DOES affect it (REG L654)
    const preExistingNegate = AbilityModifierService.canAffectAbility({
      sourceCard: goodSource,
      targetCard,
      targetAbility: cbiAbility,
      actionType: AST_ACTIONS.NEGATE,
      sourcePlayedAtSeq: 2,
      targetPlayedAtSeq: 4,
    });
    expect(preExistingNegate.affected).toBe(true);
    expect(preExistingNegate.reason).toBe(MODIFIER_BLOCK_REASONS.NONE);
  });

  test("preceding-ability scoping: unspecified CBI/CBN on a later sentence modifies earlier abilities only", () => {
    const targetCard = mkCard({ id: "multi-ab" });
    const ab1 = { ability_id: "ab-1" };
    const ab2Mod = {
      ability_id: "ab-2",
      modifiers: [{ modifier_type: ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED }],
    };
    const ab3After = { ability_id: "ab-3" };
    const allTargetAbilities = [ab1, ab2Mod, ab3After];

    expect(
      AbilityModifierService.hasModifier(targetCard, ab1, ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED, {
        allTargetAbilities,
      })
    ).toBe(true);
    expect(
      AbilityModifierService.hasModifier(targetCard, ab3After, ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED, {
        allTargetAbilities,
      })
    ).toBe(false);
  });

  test("sideProtectedResolver integrates conditional static protection abilities", () => {
    const targetCard = mkCard({ id: "cond-cbn" });
    const res = AbilityModifierService.canAffectAbility({
      sourceCard: goodSource,
      targetCard,
      targetAbility: { ability_id: "ab-1" },
      actionType: AST_ACTIONS.NEGATE,
      sideProtectedResolver: (_card, modType) => modType === ABILITY_MODIFIER_TYPES.CANNOT_BE_NEGATED,
    });
    expect(res.affected).toBe(false);
    expect(res.reason).toBe(MODIFIER_BLOCK_REASONS.CANNOT_BE_NEGATED);
  });

  test("negate cannot negate itself (REG Negate -> Special Conditions)", () => {
    const res = AbilityModifierService.canAffectAbility({
      sourceCard: goodSource,
      sourceAbility: { ability_id: "ab-self" },
      targetCard: goodSource,
      targetAbility: { ability_id: "ab-self" },
      actionType: AST_ACTIONS.NEGATE,
    });
    expect(res).toEqual({
      affected: false,
      targetable: false,
      reason: MODIFIER_BLOCK_REASONS.SELF_NEGATE,
    });
  });

  test("separates card-only protection from ability protection (REG Interrupt/Negate How to Play)", () => {
    const cardOnlyProt = mkCard({
      id: "prot-card-only",
      isProtected: true,
      _protection: { all_cards: true },
    });
    const targetCheck = AbilityModifierService.canTargetAbility({
      sourceCard: goodSource,
      targetCard: cardOnlyProt,
      targetAbility: { ability_id: "ab-1" },
      actionType: AST_ACTIONS.NEGATE,
    });
    expect(targetCheck.canTargetCard).toBe(false);
    expect(targetCheck.canTargetAbility).toBe(true);
    expect(targetCheck.canTarget).toBe(true);

    const abilityProtected = mkCard({
      id: "prot-ability",
      isProtected: true,
      _protection: { actions: [AST_ACTIONS.NEGATE] },
    });
    const blocked = AbilityModifierService.canAffectAbility({
      sourceCard: goodSource,
      targetCard: abilityProtected,
      targetAbility: { ability_id: "ab-1" },
      actionType: AST_ACTIONS.NEGATE,
    });
    expect(blocked.affected).toBe(false);
    expect(blocked.reason).toBe(MODIFIER_BLOCK_REASONS.CARD_OR_ABILITY_PROTECTED);
  });

  test("card_sources card-only protection allows INTERRUPT and NEGATE on the card's ability (REG L1839-1840)", () => {
    const evilOtHumanEnh = mkCard({
      id: "evil-enh",
      Type: "Evil Enhancement",
      Alignment: "Evil",
      controllerId: "p2",
      ownerId: "p2",
    });
    const heroWithCardSourcesProt = mkCard({
      id: "abram-like",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p1",
      ownerId: "p1",
      isProtected: true,
      _protection: {
        card_sources: [
          { target_type: "character", alignment: "evil", is_human: true, testament: "OT", zone_owner: "both" },
        ],
      },
    });
    const evilOtHumanChar = mkCard({
      id: "evil-ot-human",
      Type: "Evil Character",
      Alignment: "Evil",
      Testament: "OT",
      ORDIR: ["Human", "OT Character"],
      controllerId: "p2",
      ownerId: "p2",
      zone: "battlefield",
    });
    const room = {
      state: { battlefield: [heroWithCardSourcesProt, evilOtHumanChar] },
      cardLookup: new Map(),
    };

    const intCheck = AbilityModifierService.canTargetAbility({
      sourceCard: evilOtHumanEnh,
      targetCard: heroWithCardSourcesProt,
      targetAbility: { ability_id: "protect_from_evil_ot_humans" },
      actionType: AST_ACTIONS.INTERRUPT,
      context: { room, actorCard: evilOtHumanChar },
    });
    expect(intCheck.canTargetCard).toBe(false);
    expect(intCheck.canTargetAbility).toBe(true);
    expect(intCheck.canTarget).toBe(true);

    const negAffect = AbilityModifierService.canAffectAbility({
      sourceCard: evilOtHumanEnh,
      targetCard: heroWithCardSourcesProt,
      targetAbility: { ability_id: "protect_from_evil_ot_humans" },
      actionType: AST_ACTIONS.NEGATE,
      context: { room, actorCard: evilOtHumanChar },
    });
    expect(negAffect.affected).toBe(true);

    const fullAbilityProt = mkCard({
      id: "full-ability-prot",
      Type: "Hero",
      Alignment: "Good",
      controllerId: "p1",
      ownerId: "p1",
      isProtected: true,
      _protection: { all_abilities: true },
    });
    const blockedInt = AbilityModifierService.canAffectAbility({
      sourceCard: evilOtHumanEnh,
      targetCard: fullAbilityProt,
      targetAbility: { ability_id: "ab-1" },
      actionType: AST_ACTIONS.INTERRUPT,
    });
    expect(blockedInt.affected).toBe(false);
    expect(blockedInt.reason).toBe(MODIFIER_BLOCK_REASONS.CARD_OR_ABILITY_PROTECTED);
  });
});

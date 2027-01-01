import test from "node:test";
import assert from "node:assert/strict";
import { AstMetadataLookup, getDefaultAstMetadataLookup } from "../src/engine/AstMetadataLookup.js";
import {
  scoreOptionalAbilityResponse,
  scoreTargetSelectionResponse,
} from "../src/engine/AstPromptScorer.js";
import { canEnhancementCounterSiSource } from "../src/engine/SiLegalityPrecheck.js";
import { ZONES } from "../../shared/zones.js";
import { PHASES } from "../../shared/phases.js";
import { CARD_TYPES } from "../../shared/card-constants.js";
import { BATTLE_RESCUE_SELECTION_ID } from "../src/config.js";

const BOT_ID = "bot_session";
const OPP_ID = "opp_session";

function makeCard(overrides = {}) {
  return {
    id: overrides.id || "c_1",
    templateId: overrides.templateId || "",
    Name: overrides.Name || "Test Card",
    Type: overrides.Type || CARD_TYPES.HERO,
    Alignment: overrides.Alignment || "Good",
    Brigade: overrides.Brigade || "Blue",
    Strength: overrides.Strength !== undefined ? String(overrides.Strength) : "5",
    Toughness: overrides.Toughness !== undefined ? String(overrides.Toughness) : "5",
    IsCharacter: overrides.IsCharacter ?? false,
    SpecialAbility: overrides.SpecialAbility ?? "",
    controllerId: overrides.controllerId || BOT_ID,
    originalOwnerId: overrides.originalOwnerId || overrides.controllerId || BOT_ID,
    zone: overrides.zone || ZONES.TERRITORY,
    counters: overrides.counters || {},
    ...overrides,
  };
}

function createAstFixtureLookup() {
  return new AstMetadataLookup({
    rawData: {
      card_removal: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "discard_target_hero",
                effects: [
                  { step: 1, action: "discard", target: { selection_mode: "manual_controller", zone_owner: "either", scope: ["in_play"] } },
                ],
              },
            ],
          },
        },
      },
      card_band: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "band_hero",
                is_optional: true,
                effects: [
                  { step: 1, action: "band", target: { selection_mode: "manual_controller", zone_owner: "controller", scope: ["territory", "hand"] } },
                ],
              },
            ],
          },
        },
      },
      card_modal_choice: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "opt_self_discard",
                is_optional: true,
                choice_group: "cg_1",
                effects: [{ step: 1, action: "discard", target: { zone_owner: "controller", scope: ["hand"] } }],
              },
              {
                ability_id: "opt_draw_cards",
                is_optional: true,
                choice_group: "cg_1",
                effects: [{ step: 1, action: "draw", target: { zone_owner: "controller", scope: ["deck"] } }],
              },
            ],
          },
        },
      },
      card_harmful_only: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "self_banish",
                is_optional: true,
                effects: [{ step: 1, action: "banish", target: { zone_owner: "controller", scope: ["territory"] } }],
              },
            ],
          },
        },
      },
      card_special_soul: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "soul_draw",
                effects: [{ step: 1, action: "draw", target: { zone_owner: "controller", scope: ["deck"] } }],
              },
            ],
          },
        },
      },
    },
  });
}

test("AstMetadataLookup loads shared/cards_logic.json and resolves templateId + __scope_ suffix", () => {
  const realLookup = getDefaultAstMetadataLookup();
  assert.ok(realLookup.byTemplateId.size > 1000, "Real cards_logic.json should index thousands of cards");

  const fixture = createAstFixtureLookup();
  const stripped = AstMetadataLookup.stripScopeSuffix("band_hero__scope_territory");
  assert.deepEqual(stripped, { baseAbilityId: "band_hero", expandedScope: "territory" });
  assert.equal(fixture.getAbilityMeta("card_band", "band_hero__scope_territory")?.abilityId, "band_hero");
});

test("AstPromptScorer destructive targeting prioritizes opponent battlefield/strongest target and picks expendable own card on forced cost", () => {
  const astLookup = createAstFixtureLookup();

  const oppBattleWeak = makeCard({ id: "opp_bf_weak", Type: CARD_TYPES.HERO, Strength: "4", Toughness: "4", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const oppBattleStrong = makeCard({ id: "opp_bf_strong", Type: CARD_TYPES.HERO, Strength: "9", Toughness: "8", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const oppTerritoryHuge = makeCard({ id: "opp_terr_huge", Type: CARD_TYPES.HERO, Strength: "12", Toughness: "12", controllerId: OPP_ID, zone: ZONES.TERRITORY });
  const myStrongHero = makeCard({ id: "my_strong", Type: CARD_TYPES.HERO, Strength: "10", Toughness: "10", controllerId: BOT_ID, zone: ZONES.TERRITORY });
  const myWeakSupport = makeCard({ id: "my_weak", Type: CARD_TYPES.FORTRESS, Alignment: "Good", Strength: "0", Toughness: "0", controllerId: BOT_ID, zone: ZONES.HAND });

  const state = {
    activePlayer: OPP_ID,
    battlefield: [oppBattleWeak, oppBattleStrong],
    effectChronicle: { items: [{ id: "it_1", cardId: "src_1", templateId: "card_removal", abilityId: "discard_target_hero", effectStepIndex: 0 }] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [myWeakSupport], territory: [myStrongHero] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [oppTerritoryHuge] }],
    ]),
  };

  const oppTargetRes = scoreTargetSelectionResponse(
    {
      itemId: "it_1",
      abilityId: "discard_target_hero",
      targetType: "card",
      eligibleCardIds: ["my_strong", "opp_terr_huge", "opp_bf_weak", "opp_bf_strong"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(oppTargetRes?.selectedCardIds, ["opp_bf_strong"]);

  // Mandatory own-card choice selects the most expendable own card.
  const ownCostRes = scoreTargetSelectionResponse(
    {
      itemId: "it_1",
      abilityId: "discard_target_hero",
      targetType: "card",
      eligibleCardIds: ["my_strong", "my_weak"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(ownCostRes?.selectedCardIds, ["my_weak"]);
});

test("AstPromptScorer support/band picks character that flips battle outcome to a win", () => {
  const astLookup = createAstFixtureLookup();

  const myAttacker = makeCard({ id: "my_att", Type: CARD_TYPES.HERO, Strength: "4", Toughness: "4", controllerId: BOT_ID, zone: ZONES.BATTLEFIELD });
  const oppBlocker = makeCard({ id: "opp_blk", Type: CARD_TYPES.EC, Alignment: "Evil", Strength: "7", Toughness: "7", controllerId: OPP_ID, zone: ZONES.BATTLEFIELD });
  const smallBand = makeCard({ id: "band_small", Type: CARD_TYPES.HERO, Strength: "2", Toughness: "2", controllerId: BOT_ID, zone: ZONES.TERRITORY });
  const winningBand = makeCard({ id: "band_win", Type: CARD_TYPES.HERO, Strength: "5", Toughness: "5", controllerId: BOT_ID, zone: ZONES.TERRITORY });

  const state = {
    activePlayer: BOT_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [myAttacker, oppBlocker],
    effectChronicle: { items: [{ id: "it_band", cardId: "my_att", templateId: "card_band", abilityId: "band_hero", effectStepIndex: 0 }] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [], territory: [smallBand, winningBand] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [] }],
    ]),
  };

  const bandRes = scoreTargetSelectionResponse(
    {
      itemId: "it_band",
      abilityId: "band_hero",
      targetType: "card",
      eligibleCardIds: ["band_small", "band_win"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: true,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(bandRes?.selectedCardIds, ["band_win"]);
});

test("AstPromptScorer optional & choice prompts accept beneficial options, decline self-harm, and pick highest-utility choice", () => {
  const astLookup = createAstFixtureLookup();

  const choiceRes = scoreOptionalAbilityResponse(
    {
      itemId: "opt_cg",
      templateId: "card_modal_choice",
      allowDecline: true,
      choices: [
        { abilityId: "opt_self_discard", label: "Discard from your hand", action: "discard", disabled: false },
        { abilityId: "opt_draw_cards", label: "Draw cards", action: "draw", disabled: false },
      ],
    },
    { sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(choiceRes, {
    itemId: "opt_cg",
    accepted: true,
    chosenAbilityId: "opt_draw_cards",
  });

  const declineHarmRes = scoreOptionalAbilityResponse(
    {
      itemId: "opt_harm",
      templateId: "card_harmful_only",
      abilityId: "self_banish",
      action: "banish",
      allowDecline: true,
    },
    { sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(declineHarmRes, { itemId: "opt_harm", accepted: false });

  // Mandatory choice group picks best enabled option even if allowDecline is false.
  const mandatoryChoiceRes = scoreOptionalAbilityResponse(
    {
      itemId: "opt_mand",
      templateId: "card_modal_choice",
      allowDecline: false,
      choices: [
        { abilityId: "opt_draw_cards", label: "Draw cards", action: "draw", disabled: true },
        { abilityId: "opt_self_discard", label: "Discard", action: "discard", disabled: false },
      ],
    },
    { sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(mandatoryChoiceRes, {
    itemId: "opt_mand",
    accepted: true,
    chosenAbilityId: "opt_self_discard",
  });
});

test("AstPromptScorer battle_resolution_rescue prioritizes special-ability opponent Lost Souls and surrenders vanilla own Lost Souls", () => {
  const astLookup = createAstFixtureLookup();

  const oppVanillaSoul = makeCard({ id: "ls_opp_van", Name: "Lost Soul", Type: CARD_TYPES.LOST_SOUL, SpecialAbility: "", controllerId: OPP_ID, zone: ZONES.LAND_OF_BONDAGE });
  const oppSpecialSoul = makeCard({ id: "ls_opp_spec", Name: "Lost Soul (Hopper)", templateId: "card_special_soul", Type: CARD_TYPES.LOST_SOUL, SpecialAbility: "Draw 1", controllerId: OPP_ID, zone: ZONES.LAND_OF_BONDAGE });
  const myVanillaSoul = makeCard({ id: "ls_my_van", Name: "Lost Soul", Type: CARD_TYPES.LOST_SOUL, SpecialAbility: "None", controllerId: BOT_ID, zone: ZONES.LAND_OF_BONDAGE });
  const mySpecialSoul = makeCard({ id: "ls_my_spec", Name: "Lost Soul (Site)", templateId: "card_special_soul", Type: CARD_TYPES.LOST_SOUL, SpecialAbility: "Draw 1", controllerId: BOT_ID, zone: ZONES.LAND_OF_BONDAGE });

  const state = {
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, land_of_bondage: [mySpecialSoul, myVanillaSoul] }],
      [OPP_ID, { sessionId: OPP_ID, land_of_bondage: [oppVanillaSoul, oppSpecialSoul] }],
    ]),
  };

  const rescueOppRes = scoreTargetSelectionResponse(
    {
      itemId: "br_1",
      abilityId: BATTLE_RESCUE_SELECTION_ID,
      targetType: "card",
      eligibleCardIds: ["ls_opp_van", "ls_opp_spec"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(rescueOppRes?.selectedCardIds, ["ls_opp_spec"]);

  const surrenderOwnRes = scoreTargetSelectionResponse(
    {
      itemId: "br_2",
      abilityId: BATTLE_RESCUE_SELECTION_ID,
      targetType: "card",
      eligibleCardIds: ["ls_my_spec", "ls_my_van"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(surrenderOwnRes?.selectedCardIds, ["ls_my_van"]);
});

test("AstPromptScorer respects minTargets/maxTargets up-to cutoff, canCancel on negative options, and pile polarity", () => {
  const astLookup = createAstFixtureLookup();

  const oppA = makeCard({ id: "opp_a", Type: CARD_TYPES.HERO, Strength: "8", Toughness: "8", controllerId: OPP_ID, zone: ZONES.TERRITORY });
  const myB = makeCard({ id: "my_b", Type: CARD_TYPES.HERO, Strength: "6", Toughness: "6", controllerId: BOT_ID, zone: ZONES.TERRITORY });

  const state = {
    effectChronicle: { items: [{ id: "it_1", templateId: "card_removal", abilityId: "discard_target_hero", effectStepIndex: 0 }] },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, territory: [myB], discard: [myB] }],
      [OPP_ID, { sessionId: OPP_ID, territory: [oppA], deck: [oppA] }],
    ]),
  };

  // "Up to 2" selects positive opponent target and stops before negative own target.
  const upToRes = scoreTargetSelectionResponse(
    {
      itemId: "it_1",
      abilityId: "discard_target_hero",
      targetType: "card",
      eligibleCardIds: ["my_b", "opp_a"],
      minTargets: 0,
      maxTargets: 2,
      canCancel: false,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(upToRes?.selectedCardIds, ["opp_a"]);

  // Cancels when all eligible targets have negative utility and canCancel is true.
  const cancelRes = scoreTargetSelectionResponse(
    {
      itemId: "it_1",
      abilityId: "discard_target_hero",
      targetType: "card",
      eligibleCardIds: ["my_b"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: true,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(cancelRes, { abilityId: "discard_target_hero", itemId: "it_1", cancelled: true });

  // Destructive pile selection picks opponent pile over own pile.
  const pileRes = scoreTargetSelectionResponse(
    {
      itemId: "it_1",
      abilityId: "discard_target_hero",
      targetType: "pile",
      eligiblePiles: [
        { id: `${BOT_ID}:discard`, ownerId: BOT_ID, zone: ZONES.DISCARD },
        { id: `${OPP_ID}:deck`, ownerId: OPP_ID, zone: ZONES.DECK },
      ],
      minTargets: 1,
      maxTargets: 1,
      canCancel: true,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.equal(pileRes?.selectedPileId, `${OPP_ID}:deck`);
});

test("AstPromptScorer treats 'Meek (has no special ability)' Lost Souls (1231901545) as vanilla and resolves automatic_all either pile choice", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      1231901545: {
        card_id: "1231901545",
        sides: { top: { is_meek: true, abilities: [] } },
      },
      card_special_soul: {
        card_id: "card_special_soul",
        sides: { top: { abilities: [{ ability_id: "ls_draw", effects: [{ step: 1, action: "draw" }] }] } },
      },
      837832139: {
        card_id: "837832139",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "star_banish_evil_discard",
                is_star: true,
                effects: [
                  {
                    step: 1,
                    action: "banish",
                    target: {
                      selection_mode: "automatic_all",
                      zone_owner: "either",
                      scope: ["discard_pile"],
                      alignment: "evil",
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });

  const oppMeekSoul = makeCard({
    id: "ls_opp_meek",
    templateId: "1231901545",
    Name: 'Lost Soul "Meek" [Revelation 3:17]',
    Type: CARD_TYPES.LOST_SOUL,
    IsMeek: true,
    SpecialAbility: "Meek (has no special ability)",
    controllerId: OPP_ID,
    zone: ZONES.LAND_OF_BONDAGE,
  });
  const oppSpecialSoul = makeCard({
    id: "ls_opp_spec",
    templateId: "card_special_soul",
    Name: "Lost Soul (Hopper)",
    Type: CARD_TYPES.LOST_SOUL,
    SpecialAbility: "Draw 1",
    controllerId: OPP_ID,
    zone: ZONES.LAND_OF_BONDAGE,
  });
  const myEvilDisc = makeCard({ id: "my_ed", Alignment: "Evil", controllerId: BOT_ID, zone: ZONES.DISCARD });
  const oppEvilDisc = makeCard({ id: "opp_ed", Alignment: "Evil", controllerId: OPP_ID, zone: ZONES.DISCARD });

  const state = {
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, land_of_bondage: [], discard: [myEvilDisc] }],
      [OPP_ID, { sessionId: OPP_ID, land_of_bondage: [oppMeekSoul, oppSpecialSoul], discard: [oppEvilDisc] }],
    ]),
  };

  // Bot rescues special Lost Soul over vanilla Meek Lost Soul
  const rescueRes = scoreTargetSelectionResponse(
    {
      itemId: "br_meek",
      abilityId: BATTLE_RESCUE_SELECTION_ID,
      targetType: "card",
      eligibleCardIds: ["ls_opp_meek", "ls_opp_spec"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(rescueRes?.selectedCardIds, ["ls_opp_spec"]);

  // Destructive automatic_all + zone_owner: "either" pile choice picks opponent's discard pile
  const banishPileRes = scoreTargetSelectionResponse(
    {
      itemId: "it_ban",
      templateId: "837832139",
      abilityId: "star_banish_evil_discard",
      targetType: "pile",
      targetZone: ZONES.DISCARD,
      eligiblePiles: [
        { id: `${BOT_ID}:discard`, ownerId: BOT_ID, zone: ZONES.DISCARD },
        { id: `${OPP_ID}:discard`, ownerId: OPP_ID, zone: ZONES.DISCARD },
      ],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.equal(banishPileRes?.selectedPileId, `${OPP_ID}:discard`);

  // zone_owner: "either" on hand (look) prefers opponent's hand even when bot's own hand has more cards
  const lookHandLookup = new AstMetadataLookup({
    rawData: {
      tpl_children_rr2: {
        card_id: "tpl_children_rr2",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "children_look",
                effects: [
                  {
                    step: 1,
                    action: "look",
                    target: { selection_mode: "automatic_all", zone_owner: "either", scope: ["hand"], target_type: "card" },
                  },
                ],
              },
              {
                ability_id: "children_reserve_top_deck",
                effects: [
                  {
                    step: 1,
                    action: "reserve",
                    target: { selection_mode: "automatic_next", zone_owner: "either", scope: ["deck"], target_type: "card", count: { fixed_value: 2 } },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });
  const handDeckState = {
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [makeCard({ id: "b1" }), makeCard({ id: "b2" }), makeCard({ id: "b3" }), makeCard({ id: "b4" }), makeCard({ id: "b5" })], deck: [makeCard({ id: "bd1" }), makeCard({ id: "bd2" })] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [makeCard({ id: "o1" })], deck: [makeCard({ id: "od1" }), makeCard({ id: "od2" })] }],
    ]),
  };
  const lookHandRes = scoreTargetSelectionResponse(
    {
      itemId: "it_look_hand",
      templateId: "tpl_children_rr2",
      abilityId: "children_look",
      targetType: "pile",
      targetZone: ZONES.HAND,
      eligiblePiles: [
        { id: `${BOT_ID}:hand`, ownerId: BOT_ID, zone: ZONES.HAND },
        { id: `${OPP_ID}:hand`, ownerId: OPP_ID, zone: ZONES.HAND },
      ],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state: handDeckState, sessionId: BOT_ID, astLookup: lookHandLookup },
  );
  assert.equal(lookHandRes?.selectedPileId, `${OPP_ID}:hand`);

  const reserveDeckRes = scoreTargetSelectionResponse(
    {
      itemId: "it_res_deck",
      templateId: "tpl_children_rr2",
      abilityId: "children_reserve_top_deck",
      targetType: "pile",
      targetZone: ZONES.DECK,
      eligiblePiles: [
        { id: `${BOT_ID}:deck`, ownerId: BOT_ID, zone: ZONES.DECK },
        { id: `${OPP_ID}:deck`, ownerId: OPP_ID, zone: ZONES.DECK },
      ],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state: handDeckState, sessionId: BOT_ID, astLookup: lookHandLookup },
  );
  assert.equal(reserveDeckRes?.selectedPileId, `${OPP_ID}:deck`);
});

test("AstPromptScorer prioritizes SI trigger card and active chronicle threat over higher-stat battle character", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_negate_enh: {
        card_id: "tpl_negate_enh",
        sides: {
          top: {
            abilities: [
              {
                ability_id: "negate_opp_card",
                effects: [
                  {
                    step: 1,
                    action: "negate",
                    target: { selection_mode: "manual_controller", zone_owner: "opponent", scope: ["in_play"] },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });

  const chenaniah = makeCard({
    id: "opp_chenaniah",
    Name: "Chenaniah, Chief Singer",
    Type: CARD_TYPES.HERO,
    Alignment: "Good",
    Strength: "9",
    Toughness: "9",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const royalParade = makeCard({
    id: "opp_royal_parade",
    Name: "Royal Parade (LoC)",
    Type: CARD_TYPES.GOOD_ENHANCEMENT,
    Alignment: "Good",
    Strength: "0",
    Toughness: "0",
    IsCharacter: false,
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const botBlocker = makeCard({
    id: "bot_ec",
    Name: "Bot Blocker",
    Type: CARD_TYPES.EVIL_CHARACTER,
    Alignment: "Evil",
    Strength: "6",
    Toughness: "6",
    IsCharacter: true,
    controllerId: BOT_ID,
    zone: ZONES.BATTLEFIELD,
  });

  // 1. Direct Special Initiative with explicit siTriggerCardId (e.g. Royal Parade triggered SI)
  const siState = {
    currentPhase: "battle",
    battlefield: [chenaniah, royalParade, botBlocker],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [{ id: "ci_rp", cardId: "opp_royal_parade", controllerId: OPP_ID }],
      history: [],
    },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, territory: [], hand: [], discard: [] }],
      [OPP_ID, { sessionId: OPP_ID, territory: [], hand: [], discard: [] }],
    ]),
  };

  const directRes = scoreTargetSelectionResponse(
    {
      itemId: "it_neg_1",
      templateId: "tpl_negate_enh",
      abilityId: "negate_opp_card",
      targetType: "card",
      eligibleCardIds: ["opp_chenaniah", "opp_royal_parade"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state: siState, sessionId: BOT_ID, astLookup, siTriggerCardId: "opp_royal_parade" },
  );
  assert.deepEqual(directRes?.selectedCardIds, ["opp_royal_parade"]);

  // 2. Chained SI card (SI flag already consumed, fallback via chronicle history)
  const chainedState = {
    currentPhase: "battle",
    battlefield: [chenaniah, royalParade, botBlocker],
    battle: { specialInitiativePlayerId: "" },
    effectChronicle: {
      items: [],
      history: [
        { id: "ci_rp", cardId: "opp_royal_parade", controllerId: OPP_ID },
        { id: "ci_mop", cardId: "bot_mask", controllerId: BOT_ID },
      ],
    },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, territory: [], hand: [], discard: [] }],
      [OPP_ID, { sessionId: OPP_ID, territory: [], hand: [], discard: [] }],
    ]),
  };

  const chainedRes = scoreTargetSelectionResponse(
    {
      itemId: "it_neg_2",
      templateId: "tpl_negate_enh",
      abilityId: "negate_opp_card",
      targetType: "card",
      eligibleCardIds: ["opp_chenaniah", "opp_royal_parade"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state: chainedState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(chainedRes?.selectedCardIds, ["opp_royal_parade"]);
});

test("AstPromptScorer declines Special Initiative prompt when removing ability is both CBI and CBN", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_cbi_cbn_removal: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "cbi_cbn_discard",
                is_interruptible: false,
                is_negatable: false,
                effects: [{ step: 1, action: "discard", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
      tpl_si_negate: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "negate_enh",
                effects: [{ step: 1, action: "negate", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
    },
  });

  const botEc = makeCard({
    id: "bot_ec",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    controllerId: BOT_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const botNegEnh = makeCard({
    id: "bot_neg_enh",
    templateId: "tpl_si_negate",
    Type: CARD_TYPES.EE,
    Alignment: "Evil",
    Brigade: "Black",
    controllerId: BOT_ID,
    zone: ZONES.HAND,
  });

  const state = {
    activePlayer: OPP_ID,
    currentPhase: PHASES.BATTLE,
    battlefield: [botEc],
    battle: { specialInitiativePlayerId: BOT_ID },
    effectChronicle: {
      items: [
        {
          id: "ci_cbi_cbn",
          cardId: "opp_removal_card",
          templateId: "tpl_cbi_cbn_removal",
          abilityId: "cbi_cbn_discard",
          controllerId: OPP_ID,
        },
      ],
    },
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [botNegEnh], territory: [] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [] }],
    ]),
  };

  const res = scoreOptionalAbilityResponse(
    {
      itemId: "ci_cbi_cbn",
      cardId: "opp_removal_card",
      templateId: "tpl_cbi_cbn_removal",
      abilityId: "special_initiative",
      action: "special_initiative",
      allowDecline: true,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(res, { itemId: "ci_cbi_cbn", accepted: false });
});

test("AstPromptScorer declines optional manual-target abilities (discard, play, look) when no valid or beneficial target exists", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_opt_discard: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "opt_discard_any",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: "discard",
                    target: { selection_mode: "manual_controller", zone_owner: "either", scope: ["in_play"], target_type: "hero" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_opt_play: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "opt_play_hero",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: "play",
                    target: { selection_mode: "manual_controller", zone_owner: "controller", scope: ["hand"], target_type: "hero" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_opt_look: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "opt_look_opp_hand",
                is_optional: true,
                effects: [
                  {
                    step: 1,
                    action: "look",
                    target: { selection_mode: "manual_controller", zone_owner: "opponent", scope: ["hand"] },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });

  const myHero = makeCard({ id: "my_hero", Type: CARD_TYPES.HERO, controllerId: BOT_ID, zone: ZONES.TERRITORY });
  const myEnh = makeCard({ id: "my_enh", Type: CARD_TYPES.GE, controllerId: BOT_ID, zone: ZONES.HAND });
  const oppHero = makeCard({ id: "opp_hero", Type: CARD_TYPES.HERO, controllerId: OPP_ID, zone: ZONES.TERRITORY });

  // 1. Optional discard ("either"): only own Hero in play -> decline instead of accepting & cancelling.
  const onlyOwnState = {
    battlefield: [],
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [myEnh], territory: [myHero] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [] }],
    ]),
  };
  const discardDecline = scoreOptionalAbilityResponse(
    { itemId: "opt_d1", templateId: "tpl_opt_discard", abilityId: "opt_discard_any", action: "discard", allowDecline: true },
    { state: onlyOwnState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(discardDecline, { itemId: "opt_d1", accepted: false });

  // With opponent Hero in play -> accept.
  const withOppState = {
    battlefield: [],
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, hand: [myHero], territory: [myHero] }],
      [OPP_ID, { sessionId: OPP_ID, hand: [{ id: "masked_opp_hand_1" }], territory: [oppHero] }],
    ]),
  };
  const discardAccept = scoreOptionalAbilityResponse(
    { itemId: "opt_d2", templateId: "tpl_opt_discard", abilityId: "opt_discard_any", action: "discard", allowDecline: true },
    { state: withOppState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(discardAccept, { itemId: "opt_d2", accepted: true });

  // 2. Optional play Hero from hand: no Hero in hand -> decline; Hero in hand -> accept.
  const playDecline = scoreOptionalAbilityResponse(
    { itemId: "opt_p1", templateId: "tpl_opt_play", abilityId: "opt_play_hero", action: "play", allowDecline: true },
    { state: onlyOwnState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(playDecline, { itemId: "opt_p1", accepted: false });

  const playAccept = scoreOptionalAbilityResponse(
    { itemId: "opt_p2", templateId: "tpl_opt_play", abilityId: "opt_play_hero", action: "play", allowDecline: true },
    { state: withOppState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(playAccept, { itemId: "opt_p2", accepted: true });

  // 3. Optional look at opponent's hand: empty -> decline; masked card present -> accept.
  const lookDecline = scoreOptionalAbilityResponse(
    { itemId: "opt_l1", templateId: "tpl_opt_look", abilityId: "opt_look_opp_hand", action: "look", allowDecline: true },
    { state: onlyOwnState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(lookDecline, { itemId: "opt_l1", accepted: false });

  const lookAccept = scoreOptionalAbilityResponse(
    { itemId: "opt_l2", templateId: "tpl_opt_look", abilityId: "opt_look_opp_hand", action: "look", allowDecline: true },
    { state: withOppState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(lookAccept, { itemId: "opt_l2", accepted: true });

  // 4. Mandatory prompt (allowDecline: false) still accepts even without targets.
  const mandatoryAccept = scoreOptionalAbilityResponse(
    { itemId: "opt_m1", templateId: "tpl_opt_play", abilityId: "opt_play_hero", action: "play", allowDecline: false },
    { state: onlyOwnState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(mandatoryAccept, { itemId: "opt_m1", accepted: true });
});

test("SiLegalityPrecheck blocks SI Enhancements with unmet conditions or target-filter mismatches", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_cond_negate: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "cond_negate",
                conditions: [
                  {
                    condition_type: "zone_check",
                    operator: ">=",
                    value: 2,
                    selector: { zone_owner: "controller", scope: ["territory"], target_type: "hero" },
                  },
                ],
                effects: [
                  {
                    step: 1,
                    action: "negate",
                    target: { selection_mode: "automatic_last", zone_owner: "opponent" },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_ge_only_negate: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "negate_good_enh",
                effects: [
                  {
                    step: 1,
                    action: "negate",
                    target: {
                      selection_mode: "manual_controller",
                      zone_owner: "opponent",
                      target_type: "good enhancement",
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_opp_ec_source: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ec_banish",
                effects: [{ step: 1, action: "banish", target: { zone_owner: "opponent", scope: ["battle"] } }],
              },
            ],
          },
        },
      },
    },
  });

  const condEnh = makeCard({ id: "enh_cond", templateId: "tpl_cond_negate", Type: CARD_TYPES.GE, Brigade: "Blue" });
  const geOnlyEnh = makeCard({ id: "enh_ge_only", templateId: "tpl_ge_only_negate", Type: CARD_TYPES.GE, Brigade: "Blue" });
  const oppEc = makeCard({
    id: "opp_ec",
    templateId: "tpl_opp_ec_source",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    controllerId: OPP_ID,
    zone: ZONES.BATTLEFIELD,
  });
  const siItem = { id: "ci_ec", cardId: "opp_ec", templateId: "tpl_opp_ec_source", abilityId: "ec_banish" };

  const stateMissingHero = {
    currentPhase: "battle",
    battlefield: [oppEc],
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, territory: [], hand: [condEnh, geOnlyEnh] }],
      [OPP_ID, { sessionId: OPP_ID, territory: [], hand: [] }],
    ]),
  };

  assert.equal(
    canEnhancementCounterSiSource({
      enhCard: condEnh,
      siItem,
      siProtection: {},
      state: stateMissingHero,
      mySessionId: BOT_ID,
      astLookup,
    }).legal,
    false,
  );
  assert.equal(
    canEnhancementCounterSiSource({
      enhCard: geOnlyEnh,
      siItem,
      siProtection: {},
      state: stateMissingHero,
      mySessionId: BOT_ID,
      astLookup,
    }).legal,
    false,
  );

  const stateWithTwoHeroes = {
    ...stateMissingHero,
    players: new Map([
      [
        BOT_ID,
        {
          sessionId: BOT_ID,
          territory: [
            makeCard({ id: "h1", Type: CARD_TYPES.HERO, controllerId: BOT_ID, zone: ZONES.TERRITORY }),
            makeCard({ id: "h2", Type: CARD_TYPES.HERO, controllerId: BOT_ID, zone: ZONES.TERRITORY }),
          ],
          hand: [condEnh],
        },
      ],
      [OPP_ID, { sessionId: OPP_ID, territory: [], hand: [] }],
    ]),
  };
  assert.equal(
    canEnhancementCounterSiSource({
      enhCard: condEnh,
      siItem,
      siProtection: {},
      state: stateWithTwoHeroes,
      mySessionId: BOT_ID,
      astLookup,
    }).legal,
    true,
  );
});

test("AstPromptScorer reserve_pile tutor prioritizes missing blocker/attacker and matching brigade Enhancements", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_reserve_search: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "search_reserve",
                effects: [
                  {
                    step: 1,
                    action: "take",
                    target: { selection_mode: "manual_controller", zone_owner: "controller", scope: ["reserve_pile"] },
                  },
                ],
              },
            ],
          },
        },
      },
    },
  });

  const reserveEc = makeCard({
    id: "res_ec",
    Name: "Reserve Blocker",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Brigade: "Black",
    Strength: "5",
    Toughness: "5",
    IsCharacter: true,
    zone: ZONES.RESERVE,
  });
  const reserveUnmatchedEnh = makeCard({
    id: "res_enh_red",
    Name: "Red Buff",
    Type: CARD_TYPES.GE,
    Alignment: "Good",
    Brigade: "Red",
    Strength: "6",
    Toughness: "6",
    zone: ZONES.RESERVE,
  });
  const reserveBlueEnh = makeCard({
    id: "res_enh_blue",
    Name: "Blue Shield",
    Type: CARD_TYPES.GE,
    Alignment: "Good",
    Brigade: "Blue",
    Strength: "3",
    Toughness: "3",
    zone: ZONES.RESERVE,
  });
  const battleBlueHero = makeCard({
    id: "bf_blue_hero",
    Type: CARD_TYPES.HERO,
    Brigade: "Blue",
    controllerId: BOT_ID,
    zone: ZONES.BATTLEFIELD,
  });

  const noBlockerState = {
    currentPhase: "battle",
    battlefield: [battleBlueHero],
    players: new Map([
      [
        BOT_ID,
        {
          sessionId: BOT_ID,
          hand: [],
          territory: [],
          reserve: [reserveEc, reserveUnmatchedEnh],
        },
      ],
      [OPP_ID, { sessionId: OPP_ID, hand: [], territory: [], reserve: [] }],
    ]),
  };

  const blockerPick = scoreTargetSelectionResponse(
    {
      itemId: "it_res_1",
      templateId: "tpl_reserve_search",
      abilityId: "search_reserve",
      targetType: "card",
      targetZone: ZONES.RESERVE,
      eligibleCardIds: ["res_enh_red", "res_ec"],
      pileCards: [reserveUnmatchedEnh, reserveEc],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state: noBlockerState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(blockerPick?.selectedCardIds, ["res_ec"]);

  const enhPick = scoreTargetSelectionResponse(
    {
      itemId: "it_res_2",
      templateId: "tpl_reserve_search",
      abilityId: "search_reserve",
      targetType: "card",
      targetZone: ZONES.RESERVE,
      eligibleCardIds: ["res_enh_red", "res_enh_blue"],
      pileCards: [reserveUnmatchedEnh, reserveBlueEnh],
      minTargets: 1,
      maxTargets: 1,
      canCancel: false,
    },
    { state: noBlockerState, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(enhPick?.selectedCardIds, ["res_enh_blue"]);
});

test("AstPromptScorer never selects cannot_be_negated cards as targets for negate effects", () => {
  const astLookup = new AstMetadataLookup({
    rawData: {
      tpl_three_woes: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "tw_negate",
                effects: [
                  {
                    step: 1,
                    action: "negate",
                    target: { selection_mode: "manual_controller", zone_owner: "opponent", scope: ["in_play"] },
                  },
                ],
              },
            ],
          },
        },
      },
      tpl_cbn_ec: {
        sides: {
          top: {
            modifiers: [{ modifier_type: "cannot_be_negated", applies_to: "this_side" }],
            abilities: [
              {
                ability_id: "ec_ab",
                is_negatable: false,
                effects: [{ step: 1, action: "discard", target: { zone_owner: "opponent", scope: ["in_play"] } }],
              },
            ],
          },
        },
      },
      tpl_normal_ec: {
        sides: {
          top: {
            abilities: [
              {
                ability_id: "ec_norm_ab",
                is_negatable: true,
                effects: [{ step: 1, action: "draw", target: { zone_owner: "controller", scope: ["deck"] } }],
              },
            ],
          },
        },
      },
    },
  });

  const cbnEc = makeCard({
    id: "opp_cbn_ec",
    templateId: "tpl_cbn_ec",
    Name: "High-Stat CBN Character",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Strength: "12",
    Toughness: "12",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.TERRITORY,
  });
  const normalEc = makeCard({
    id: "opp_norm_ec",
    templateId: "tpl_normal_ec",
    Name: "Low-Stat Normal Character",
    Type: CARD_TYPES.EC,
    Alignment: "Evil",
    Strength: "3",
    Toughness: "3",
    IsCharacter: true,
    controllerId: OPP_ID,
    zone: ZONES.TERRITORY,
  });

  const state = {
    currentPhase: PHASES.PREP,
    battlefield: [],
    players: new Map([
      [BOT_ID, { sessionId: BOT_ID, territory: [], hand: [] }],
      [OPP_ID, { sessionId: OPP_ID, territory: [cbnEc, normalEc], hand: [] }],
    ]),
  };

  // Must pick normalEc despite cbnEc having far higher stats
  const pickRes = scoreTargetSelectionResponse(
    {
      itemId: "it_neg_cbn_1",
      templateId: "tpl_three_woes",
      abilityId: "tw_negate",
      targetType: "card",
      eligibleCardIds: ["opp_cbn_ec", "opp_norm_ec"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: true,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.deepEqual(pickRes?.selectedCardIds, ["opp_norm_ec"]);

  // When only CBN target is offered and canCancel is true, bot cancels instead of wasting negate
  const cancelRes = scoreTargetSelectionResponse(
    {
      itemId: "it_neg_cbn_2",
      templateId: "tpl_three_woes",
      abilityId: "tw_negate",
      targetType: "card",
      eligibleCardIds: ["opp_cbn_ec"],
      minTargets: 1,
      maxTargets: 1,
      canCancel: true,
    },
    { state, sessionId: BOT_ID, astLookup },
  );
  assert.equal(cancelRes?.cancelled, true);
});

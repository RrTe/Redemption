"""Prompt template and schema definitions for AI-assisted ability parsing.

Provides a token-optimized structural specification of CardSideLogic conforming
to REG v11.1.0 without the overhead of the full Pydantic JSON schema dump.
"""

from __future__ import annotations

SLIM_SCHEMA_TEMPLATE = """{
  "modifiers": [],
  "abilities": [
    {
      "ability_id": "ability_1",
      "is_star": false,
      "activation_mode": "immediate" | "triggered" | "manually_triggered" | "static",
      "is_optional": false,
      "is_preventable": true,
      "is_interruptible": true,
      "is_negatable": true,
      "choice_group": "choice_1" | null,
      "trigger_event": "<canonical TriggerEvent or list of TriggerEvents>" | null,
      "trigger_subject": {
        "target_type": "hero" | "evil_character" | "character" | null,
        "alignment": "good" | "evil" | null,
        "gender": "male" | "female" | null,
        "brigades": []
      } | null,
      "trigger_source": {
        "zone_owner": "controller" | "opponent" | null,
        "scope": ["hand"] | ["in_play"] | null,
        "target_type": "card" | "enhancement" | "character" | null
      } | null,
      "conditions": [
        {
          "condition_type": "zone_check" | "count_comparison" | "hand_advantage" | "was_cost_paid" | "is_turn_of",
          "selector": {
            "selection_mode": "automatic_all",
            "scope": ["battle"] | ["in_play"] | ["discard_pile"] | ["hand"],
            "card_titles": []
          },
          "operator": "==" | "!=" | ">" | ">=" | "<" | "<=",
          "value": 1 | null
        }
      ],
      "costs": [],
      "effects": [
        {
          "step": 1,
          "action": "<verb: activate an ability|activate an artifact|add to battle|band|banish|begin a new phase|bounce|cannot be ignored|capture|change hand size|choose opponent|convert|copy|create a token|deactivate|discard|disease|draw|end the battle|equip|exchange|first strike|gain|give|heal|hold|ignore|immune|interrupt|look|modify_stats|negate|paralyze|place|play|play an enhancement|poison|present|prevent|protect|redirect|release|repeat|rescue|reserve|restrict|resurrect|reveal|search|set-aside|shuffle|side battle|site access|take|taunt|topdeck|toss|transfer|underdeck|use other enhancements|withdraw>",
          "effect_type": "instant" | "ongoing",
          "duration": "instant" | "this_turn" | "until_end_of_phase" | "while_condition" | "permanent",
          "target": {
            "selection_mode": "manual_controller" | "manual_opponent" | "automatic_all" | "automatic_self" | "automatic_next" | "automatic_last" | "chained_target" | "context_remainder" | "random",
            "zone_owner": "controller" | "opponent" | "both" | "either" | "target_player",
            "scope": ["in_play"] | ["battle"] | ["deck"] | ["discard_pile"] | ["hand"] | ["set_aside"] | ["land_of_redemption"] | ["reserve_pile"] | ["deck", "discard_pile"] | ["deck", "reserve_pile"],
            "target_type": "hero" | "evil_character" | "character" | "enhancement" | "artifact" | "lost_soul" | "site" | "priest" | "demon" | null,
            "brigades": [],
            "alignment": "good" | "evil" | "neutral" | null,
            "gender": "male" | "female" | null,
            "is_generic": true | false | null,
            "is_human": true | false | null,
            "classes": ["Warrior" | "Weapon" | "Territory"],
            "identifiers": [],
            "exclude_self": false,
            "state_filters": [],
            "relative_filters": [],
            "used_by": "self" | "controller" | "opponent" | null,
"exclude": TargetSelector | null,
"targets_abilities": false,
"ability_target_actions": ["ActionVerb strings..."],
"exclude_ability_actions": ["ActionVerb strings..."],
            "card_titles": [],
            "count": {"fixed_value": 1} | null,
            "ref_step": 1 | null
          },
          "protection_filter": {
            "from_harm": false,
            "actions": ["discard", "capture"],
            "except_actions": [],
            "card_sources": [
              { "selection_mode": "automatic_all", "alignment": "evil", "target_type": "card", "zone_owner": "opponent" }
            ],
            "qualifiers": []
          } | null,
          "destination": "hand" | "deck" | "discard_pile" | "in_play" | "territory" | null,
          "destination_position": "as_is",
          "target_phase": "current" | "draw_phase" | "upkeep_phase" | "preparation_phase" | "battle_phase" | "discard_phase" | null,
          "battle_restriction": "rescue_attempt" | "battle_challenge" | null,
          "resumes_previous_phase": true | false | null,
          "strength_mod": 2 | 0 | -3 | {"dynamic": {"source": "count_cards", "operation": "add", "multiplier": -1, "selector": {"selection_mode": "automatic_all", "zone_owner": "controller", "scope": ["in_play"], "target_type": "hero"}}} | null,
          "toughness_mod": 2 | 6 | -3 | {"dynamic": {"source": "count_cards", "operation": "add", "multiplier": -1, "selector": {"selection_mode": "automatic_all", "zone_owner": "controller", "scope": ["in_play"], "target_type": "hero"}}} | null,
          "creates_context_scope": false,
          "is_optional": false,
          "optional_by": "controller" | "opponent" | "both" | null,
          "dependency": "always" | "if_previous_successful" | "if_you_do" | "if_you_cannot" | "otherwise"
        }
      ],
      "modifiers": [
        {
          "modifier_type": "cannot_be_negated" | "cannot_be_interrupted" | "cannot_be_prevented" | "limit" | "instead"
        }
      ]
    }
  ]
}"""


def build_system_prompt() -> str:
    """Builds token-optimized system instruction prompt for ability AST generation.

    Args:
        None

    Returns:
        str: Formatted system prompt with slim schema and REG v11.1.0 parsing rules.
    """
    return f"""You are an expert Redemption CCG rules and card ability parser conforming to the Redemption Exegesis Guide (REG v11.1.0).
Parse raw card ability texts into valid CardSideLogic JSON conforming strictly to this structure:

{SLIM_SCHEMA_TEMPLATE}

Rules:
1. Split connected clauses into sequential steps (step 1, 2, ...).
2. Distinguish instant vs ongoing durations. Default lingering duration is "until_end_of_phase".
3. Extract modifiers ("cannot be negated", "cannot be interrupted", "cannot be prevented", "limit once per battle", etc.).
4. For target 'scope', ALWAYS provide a JSON list of canonical zones (e.g. ["in_play", "set_aside"], ["battle"], ["deck", "discard_pile"], ["deck", "reserve_pile"]). Per REG v11.1.0 (lines 404-408, 445-446, 451, 476-480), when a card states NO explicit location on a condition/count or general effect (activate an ability, interrupt, negate, prevent, banish, bounce, capture, convert, copy, discard, exchange, first strike, gain, heal, ignore, immune, protect, modify_stats, place, poison, disease, release, reserve, shuffle, site access, take, give, topdeck, underdeck, use other enhancements), ALWAYS use scope: ["in_play", "set_aside"] (the playing surface including set-aside areas) — NEVER hallucinate private zones like ["hand"], ["deck"], ["discard_pile"], or ["reserve_pile"] when no private zone is explicitly written in the card text (in Redemption, unqualified "discard a [card]", "take a [card]", "topdeck a [card]", "underdeck a [card]", "reserve a [card]", or "give a [card]" ALWAYS target ["in_play", "set_aside"], NEVER ["hand"] or ["deck"]). Use scope: ["in_play"] ONLY when the card text explicitly specifies "in play" or "field of play" (or for "set-aside" / "deactivate" effects per REG lines 470). Strictly respect verb-specific REG defaults (lines 453-475) when no location is specified: activate an artifact -> ["hand", "artifact_pile"], add to battle / band -> ["hand", "territory"], paralyze / transfer / choose opponent -> ["territory"], withdraw / redirect / toss -> ["battle"], play -> ["hand"], resurrect -> ["discard_pile"], draw -> ["deck"], present -> ["hand", "territory"]. Never use "play" or bare "reserve" as a zone; use "in_play" and "reserve_pile". When a card explicitly lists multiple zones (e.g. "from deck or Reserve", "in play or set-aside area"), include all listed zones in 'scope' within a single step instead of duplicating the ability.
5. For activation_mode, use ONLY 'immediate', 'triggered', 'manually_triggered', or 'static' (never use 'manual_triggered'). Use 'manually_triggered' ONLY for permanent card types (Artifact, Site, Fortress, City, Covenant, Curse, Lost Soul) or abilities with an explicit manual activation window ('at any time', 'during your turn/upkeep/preparation/discard phase', 'once per turn/round/game', 'Place in territory:' / 'Place on ...:', or Territory-class activations). Regular optional play/battle abilities on Heroes, Evil Characters, and Enhancements (including 'You may [cost] to [effect]' and 'You may reveal ... : ...') MUST use activation_mode: 'immediate' with is_optional: true.
6. For target zone_owner, use ONLY 'controller', 'opponent', 'both', 'either', or 'target_player'. Private-zone ownership rule (REG v11.1.0 lines 482-484): unqualified "from Reserve", "from deck", "from discard pile", or "from hand" ALWAYS means zone_owner: 'controller'; "from/in/at a|an|any|either|one player's Reserve/deck/hand/discard pile" ALWAYS means zone_owner: 'either' (even with selection_mode: 'automatic_all', e.g. "all cards in a discard pile"); use zone_owner: 'both' on private zones ONLY when card text explicitly addresses multiple players or piles (e.g. "each deck", "each player", "all Reserves", "both"). For per-territory counts ("a [X] in/from each territory"), model TWO sequential steps in 'effects' (step 1 with zone_owner: 'controller' and step 2 with zone_owner: 'opponent', both with scope: ['territory'], count: {{"fixed_value": 1}}, dependency: 'always') rather than a single step with zone_owner: 'both'. When an ability affects 'all' cards/characters in play (e.g. 'all evil enhancements in play must be discarded') or an unquantified plural noun ('Negate Evil Characters', 'Protect Lost Souls'), always use selection_mode: 'automatic_all', count: null, and zone_owner: 'both' (unless explicitly restricted to one player). Use canonical singular strings for target_type ('hero', 'evil_character', 'character', 'enhancement', 'artifact', 'fortress', 'site', 'lost_soul', 'dominant', 'covenant', 'curse', 'city', 'demon', 'angel', 'priest', 'prophet', 'king', 'queen', 'judge', 'musician', 'animal', 'beast', 'giant', 'card'). Put ONLY official specific Redemption brigade colors ('Blue', 'Red', 'White', 'Gold', 'Green', 'Teal', 'Silver', 'Purple', 'Clay', 'Brown', 'Crimson', 'Black', 'Gray', 'Orange', 'Pale Green') in 'brigades' — NEVER put 'Multi' in target 'brigades' (per REG v11.1.0, multi-brigade is not a specific brigade; ALWAYS model 'multi-brigade' / 'multibrigade' via state_filters: ['multi_brigade']); put explicit character gender filters ('male' or 'female') in 'gender' (never in 'identifiers'); put explicit generic/unique filters in 'is_generic' ('generic' -> true, 'unique' -> false, never in 'identifiers'); put explicit human/non-human filters in 'is_human' ('human' -> true, 'non-human' -> false, never in 'identifiers'); put canonical group booleans ('gospel' -> is_gospel: true, 'cloud'/'Cloud card' -> is_cloud: true, '*'/'Star card' -> is_star: true, 'meek' -> is_meek: true; never in 'identifiers'); decompose 'lamb icon' directly into target_type: 'dominant', alignment: 'good'; put canonical card class filters ('Warrior', 'Weapon', 'Territory') in 'classes' (never in 'identifiers'); put canonical ORDIR traits/subtypes/eras/books ('O.T.', 'N.T.', 'Royalty', 'Herod', 'Pharaoh', 'Thief', 'Roman Governor', 'Roman Emperor', 'Son of Anak', 'Temple', 'Temple Artifact', 'Temple Priest', 'Tabernacle', 'Tabernacle Artifact', 'Tabernacle Priest', 'Assyrian', 'Egyptian', 'Genesis', 'Exodus') in 'identifiers' (use target_type: 'city' for Temple Fortress/Site queries, 'fortress' when alignment is 'good'/'evil', 'artifact' for Temple Artifact, and 'any_of' branches on the selector to separate mixed OR targets cleanly); Name = Identifier rule (REG lines 412-413): if a referenced name is also an ORDIR identifier (e.g. Herod, Pharaoh, Thief, Roman Governor, Roman Emperor, Son of Anak), place it in 'identifiers', NEVER in 'card_titles'; put specific named cards ('Samuel', 'David', 'Job') in 'card_titles'.
7. For target selection_mode, use ONLY: 'manual_controller', 'manual_opponent', 'automatic_all', 'automatic_self', 'automatic_next', 'automatic_last', 'chained_target', 'context_remainder', or 'random'. NEVER combine selection_mode: 'automatic_all' with ANY count (fixed_value, min_value/max_value, or dynamic) on card-selecting actions (only 'restrict', 'change hand size', and 'create a token' may carry numeric parameter counts on 'automatic_all'): use 'manual_controller' (or 'manual_opponent' when the opponent chooses) for 1/N/up-to-N/any-number selections (e.g. 'take a good O.T. card from Reserve', 'discard a Hero', 'band to any number of Pharisees' -> count: {{"min_value": 0}}), 'automatic_next' for top N cards of deck or next played card, 'automatic_last' for bottom N cards of deck or last played card, and 'automatic_all' strictly with count: null (e.g. whole-zone 'look at a hand', mass effects). NEVER emit fixed_value: "all": use count: null for 'automatic_all' and 'context_remainder', and count: {{"min_value": 0}} for 'any number of [X]'. For 'all but one' / '(except 1)' effects (e.g. 'Withdraw all but one Hero'), ALWAYS use selection_mode: 'manual_controller' (or 'manual_opponent' when forced on opponent) with count: {{"dynamic": {{"source": "count_cards", "operation": "add", "multiplier": 1, "offset": -1, "selector": <matching TargetSelector>}}}}. Self-name targeting (REG v11.1.0 lines 420-435): when a card says 'Hero has...', 'This Hero has...', 'Holder is...', or refers to its own name in the singular without excluding itself and without potentially targeting multiple/duplicate cards (e.g. 'Protect Abel from capture'), ALWAYS use selection_mode: 'automatic_self' with zone_owner: 'controller' and EMPTY card_titles: [] / target_card_ids: [] (never mix automatic_self with card_titles or foreign target_card_ids; leave duplicate/multi-card/exclude self-name phrases such as 'May band to Vultures' or 'Protect your Vultures' as manual_controller/automatic_all with card_titles). Never invent hybrid values like 'automatic_controller'. When using selection_mode: 'chained_target', you MUST provide 'ref_step': <int> indicating which prior step's target is referenced (e.g. ref_step: 1). Never use 'chained_target' on step 1 (use 'automatic_all' matching the trigger or target).
8. For dependency, use ONLY: 'always', 'if_previous_successful', 'if_you_do', 'if_you_cannot', or 'otherwise'.
9. For destination & destination_position: ALWAYS emit a single canonical string for 'destination' (never a dictionary) on all zone-move verbs in BOTH 'costs' and 'effects': draw -> "hand", discard -> "discard_pile", banish -> "banish_pile", underdeck -> "deck" (with destination_position: "bottom"), topdeck -> "deck" (with destination_position: "top"), shuffle -> "deck" (or "discard_pile" ONLY when text explicitly says "into that pile" / "into discard pile"; always with destination_position: "random"), bounce -> "hand", reserve -> "reserve_pile", take -> "hand" (or "territory"/"in_play"/"battle" when taking directly into play/territory/battle).
10. For modifiers, use objects with 'modifier_type' (e.g. {{"modifier_type": "cannot_be_negated"}} or {{"modifier_type": "limit"}}), never raw strings.
11. In 'conditions', each element MUST be an object containing 'condition_type' (e.g. 'zone_check'), NOT a bare TargetSelector.
12. For triggered abilities (`activation_mode: "triggered"`), ALWAYS set `trigger_event` to a canonical atomic TriggerEvent (or list of TriggerEvents for OR-triggers like `["on_harmed", "on_defeated"]`): phases/lifecycle (`star_phase`, `draw_phase`, `upkeep`, `preparation_phase`, `battle_phase`, `discard_phase`, `on_turn_start`, `after_draw_phase`, `after_battle`, `end_of_turn`), active (`on_attack`, `on_block`, `on_present`, `on_taunt`, `on_enters_battle`, `on_band`, `on_play`, `on_put_in_play`, `on_put_in_territory`, `on_place`, `on_draw`, `on_discard`, `on_banish`, `on_bounce`, `on_capture`, `on_convert`, `on_repent`, `on_release`, `on_withdraw`, `on_rescue_attempt`, `on_rescue`, `on_successful_rescue`, `on_failed_rescue`, `on_successful_block`, `on_win_battle`, `on_lose_battle`, `on_defeat`, `on_mutual_destruction`, `on_end_battle`, `on_search`, `on_look`, `on_reveal`, `on_shuffle`, `on_exchange`, `on_equip`, `on_reserve`, `on_set_aside`, `on_underdeck`, `on_topdeck`, `on_activate`, `on_activate_artifact`, `on_deactivate`), passive (`on_attacked`, `on_blocked`, `on_banded`, `on_played`, `on_placed`, `on_drawn`, `on_discarded`, `on_banished`, `on_bounced`, `on_captured`, `on_converted`, `on_defeated`, `on_harmed`, `on_diseased`, `on_targeted`, `on_rescued`, `on_removed_from_battle`, `on_leaves_battle`, `on_returned_to_territory`, `on_leaves_play`, `on_enters_site`, `on_interrupted`, `on_negated`, `on_deactivated`, `on_underdecked`, `on_topdecked`, `on_reserved`, `on_return_from_set_aside`), thresholds (`on_zero_toughness`, `on_deck_empty`), or replacements with modifier `"instead"` (`would_be_discarded`, `would_be_banished`, `would_be_bounced`, `would_be_captured`, `would_be_converted`, `would_be_defeated`, `would_be_harmed`, `would_be_rescued`, `would_be_negated`, `would_be_interrupted`, `would_be_underdecked`, `would_be_topdecked`, `would_be_removed_from_battle`, `would_be_deactivated`, `would_draw`, `would_search`, `would_win_battle`). Never put free-text phrases in `trigger_event`. Decompose who acts/is affected into `trigger_subject` (TargetSelector or null) and causing card/ability/origin zone into `trigger_source` (TargetSelector or null; e.g. blocked from hand uses `trigger_event: "on_blocked"` and `trigger_source: {{"scope": ["hand"]}}`). Non-triggered (`immediate`, `static`, `manually_triggered`) abilities MUST leave `trigger_event`, `trigger_subject`, and `trigger_source` null.
13. For modal choices between distinct abilities (e.g. 'You may [A], or you may [B]'), model each option as an ability and assign ALL options of that choice the same 'choice_group' (e.g. "choice_1"). For 3+ options or mixed cards with separate sentences (e.g. '[S1]. May [A], or you may [B].'), assign 'choice_group' to ALL branches of that choice only — never create partial groups or singleton 'choice_group's (size 1), leave independent sentences null, and NEVER group non-exclusive 'and/or', universal 'all ... or ...', or opponent 'instead' clauses.
14. Trait- and keyword-abilities (e.g. 'First Strike', 'Site Access', 'Use Other Enhancements', 'Taunt', 'Cannot be Ignored') on characters apply to that character itself unless stated otherwise. Model them as action effects with effect_type: 'ongoing' and target: {{"selection_mode": "automatic_self", "zone_owner": "controller", "scope": ["in_play", "set_aside"]}} (if specifying target_type/alignment on automatic_self, ALWAYS match the card's actual type/alignment: 'hero'/'good' for Heroes, 'evil_character'/'evil' for Evil Characters — NEVER label an Evil Character as 'hero'/'good'). Never leave an ability with empty effects: [].
15. When card text grants or modifies combat stats (*/*, +X/+Y, -X/-Y, e.g. 'gain 0/6', 'decrease by 3/3', 'increase 2/2'), ALWAYS use action: 'modify_stats' with signed strength_mod and toughness_mod (negative integers for decreases, e.g. strength_mod: -3, toughness_mod: -3; or DynamicValue for X/X, half, double, triple). Never emit 'increase' or 'decrease' as effect action. For DynamicValue calculations with source 'count_cards' or 'count_brigades', ALWAYS populate a structured 'selector' (with canonical 'selection_mode': 'automatic_all', 'zone_owner', 'scope', 'target_type', and filters) and NEVER use legacy flat 'scope'/'target_type' on dynamic; resolve 'X = # of ...' from the card's Identifier line into 'count_cards' + selector, 'count_brigades' + selector, 'cards_drawn', or 'card_x_identifier' (with 'ref_step' when referencing a prior step's affected cards). For stat threshold filters using X (e.g. 'with toughness X or less'), put the comparison in target 'stat_filters' ({{ "stat": "toughness", "operator": "<=", "variable": "X" }}), NOT in target 'count'. For action 'begin a new phase', always provide 'target_phase' ('current', 'draw_phase', 'upkeep_phase', 'preparation_phase', 'battle_phase', 'discard_phase'). For Lost Souls, always use target_type: 'lost_soul' with alignment: null or 'neutral' (never 'evil_character').
16. Structural Target Filters & Relational Attributes: Use `exclude_self: true` for 'other', 'another', 'except this card/one/self'. Use `state_filters` (canonical StateFilter values: 'attacking', 'blocking', 'rescuing', 'opposed', 'unblocked', 'blocked', 'in_battle', 'not_in_battle', 'banded', 'lone', 'activated', 'inactive', 'captured', 'face_down', 'face_up', 'set_aside', 'equipped', 'holding_weapon', 'occupied', 'unoccupied', 'protected', 'immune', 'converted', 'poisoned', 'diseased', 'revealed', 'about_to_be_discarded', 'single_brigade', 'multi_brigade', 'attached_to_self', 'held_by_self', 'in_same_zone', 'played_this_turn', 'played_this_battle', 'drawn_this_turn', 'entered_battle_this_turn', 'first_played_this_battle', 'first_played_this_turn', 'next_played', 'last_played'). Use `relative_filters` objects `{{ "attribute": ..., "relation": ..., "reference": ... }}` for matching/same/different/opposite comparisons (e.g. matching brigade, selected brigade, opposite alignment, opposite gender). Use `used_by` (`"self"`, `"controller"`, `"opponent"`, or TargetSelector object) for 'used by [X]' qualifiers. Use `exclude` (recursive filter-only TargetSelector) for card/type/brigade exclusions like 'except a Lost Soul' or 'except a human'. Use `targets_abilities: true`, `ability_target_actions`, and `exclude_ability_actions` for targeting or exempting abilities (e.g. 'band abilities', 'except band abilities', 'special abilities'). Use only canonical ORDIR categories or approved printed attributes (never free-text clauses) in `identifiers`. When an ability grants a modifier (e.g. 'cannot be negated') to other cards, model as action: 'gain', effect_type: 'ongoing', duration: 'permanent', and modifier with applies_to: 'target_cards' (never hallucinate action: 'immune').
17. Head Judge Prohibitions Matrix (Restrict vs Prevent vs Protect):
- 'No [player] may [action]' / 'player may not [action]' / 'opponent cannot [action]' / 'restrict [player/Dominants]' is action: 'restrict' (ongoing, target zone_owner: 'opponent'|'both', target_type: null, prohibited action in target 'identifiers': ['draw'], ['play'], ['rescue attempt'], ['search']).
- 'No [card] may [action]' / '[card] cannot [action]' is action: 'prevent' (ongoing, targets the acting card: target_type: 'hero'|'evil_character'|'character'|'beast', prevented action in target 'identifiers': ['band'], ['block']).
- 'No [card] may be [action]' / '[card] cannot be [action]' is action: 'protect' (ongoing, targets the protected card: target_type: 'character'|'enhancement', protected action in identifiers or modifier: 'cannot_be_X').
18. REG Vocabulary Equivalences: Per official REG v11.1.0: 'repent' and 'fall' mean action: 'convert'; 'repel', 'repels', 'ignore', and 'return [card in battle] to territory' mean action: 'withdraw' (when targeting a brigade/character in battle, target scope is ['battle']); 'cannot enter battle', 'may not enter battle', 'cannot be blocked by', and 'may not be blocked by' mean action: 'paralyze' (ongoing/static targeting the prohibited characters in play or battle); 'return [captured/captive card] to territory' means action: 'release' (typically scope: ['land_of_bondage'], zone_owner: 'both' or 'opponent', destination: 'territory'); 'has no effect' always means action: 'negate' (same as 'renders harmless'); 'return to hand' and 'remove to owner's hand' always mean action: 'bounce' (for in-play cards); 'take prisoner' means action: 'capture'; 'restore abilities' means action: 'heal'; 'band with' and 'join the battle' mean action: 'band'; 'remove from the game' always means action: 'banish'; 'deactivate' means action: 'deactivate'; 'do this twice' means action: 'repeat'; 'put on bottom of deck' and 'return to bottom of deck' mean action: 'underdeck'; 'put on top of deck' and 'return to top of deck' mean action: 'topdeck'; 'discard as it is played' means action: 'toss'; 'force to block' means action: 'taunt'; 'present' targets scope ['hand', 'territory']; 'choose opponent' (for choosing a blocker) targets zone_owner: 'opponent' in scope ['territory'].
19. Replacement & Meta Modifiers ('instead', 'regardless', 'limit'): 'instead' represents a replacement modifier (e.g. 'if X, do Y instead') -> model in 'modifiers' with modifier_type: 'instead' and replacement_params: {{"trigger_event": "X", "replace_with_action": "Y"}}. 'regardless of [X]' (e.g. protect abilities, brigade) uses modifier_type: 'regardless'. Usage limits ('limit once per turn/battle') use modifier_type: 'limit' with limit_params: {{"count": 1, "per": "turn"|"battle"}}. ('Limit X per territory' is action: 'restrict', not a limit modifier).
20. Target Exclusions ('except'): When a target clause contains 'except [X]' (e.g. 'except meek Heroes', 'all evil characters except Assyrians', 'except a king'), extract the exception clause into target 'identifiers' (e.g. identifiers: ["except meek Heroes"]) so it is never lost or ignored.
21. Target Scope Fidelity (No Overgeneralization): When an ability targets, protects from, or negates a specific concept, effect, or label (e.g. 'poisons', 'curses', 'banding cards', 'music', 'demons'), target ONLY that specific concept (via matching identifiers or specific target_type). NEVER overgeneralize to broad card categories (e.g. do NOT expand 'poisons' to 'all evil enhancements' or 'curses' to 'all evil cards').
22. Draw Actions & Colon Context Scopes: For action: 'draw', target scope is ALWAYS ['deck'], selection_mode is ALWAYS 'automatic_next' (or 'automatic_last' ONLY when text explicitly says 'from bottom of deck'/'bottom of draw pile'; NEVER 'automatic_self' or 'manual_controller'), and destination is 'hand' (never scope: ['battle']). For colon context clauses ('Reveal opponent's hand: Draw X', 'Look at the top 3 cards of deck: Take ...'), ALWAYS place the 'reveal'/'look' step as step 1 inside 'effects' with creates_context_scope: true (NEVER inside 'costs') so subsequent steps can reference revealed cards via scope: ['context_scope'] / state_filters: ['revealed'] or ref_step: 1. When a card's Identifier defines 'X = ...', ALWAYS populate a structured count.dynamic calculation (never omit count or emit fixed_value: 1 for 'X').
23. Star Abilities: Any ability originating from a 'STAR:' or '(Star)' clause MUST set "is_star": true, "trigger_event": "star_phase", "activation_mode": "triggered", and prefix "ability_id" with "star_".
24. Protect & Immune Effects: For action: 'protect' or 'immune', 'target' represents ONLY the cards receiving the protection (e.g. selection_mode: 'automatic_self', or target_type: 'hero', identifiers: ['O.T.']). Never put protection causes, blocked actions, or harm in target 'identifiers'. Instead, populate 'protection_filter' with: 'from_harm': true (if protected from harm/negative effect), 'actions': [blocked ActionVerbs like 'discard', 'capture', 'convert', 'rescue'], 'except_actions': [ActionVerbs explicitly exempt from broader protection, e.g. 'from special abilities (except discard)' -> except_actions: ['discard']; NEVER put both 'actions' and 'except_actions' non-empty at the same time — 'actions' and 'except_actions' are mutually exclusive], and 'card_sources': [TargetSelector list defining ONLY cards the target IS protected/immune FROM]. CRITICAL POLARITY RULE: For 'except by [X]' or 'may only be rescued by [X]', NEVER place [X] directly in 'card_sources'; wrap [X] inside 'card_sources[0].exclude' on a universal source ({{"selection_mode": "automatic_all", "zone_owner": "both", "scope": ["in_play"], "target_type": "card", "exclude": {{ ... X ... }}}}), or attach 'exclude' onto the positive source selector (e.g. 'Immune to silver brigade, except Michael' -> card_sources: [{{"brigades": ["Silver"], "exclude": {{"card_titles": ["Michael"]}}}}]). For 'except [card/type]' on discard/withdraw/prevent, use 'target.exclude', NOT 'protection_filter'.
25. Exchange Abilities: Model any non-self swap ("exchange [A] with [B]") as TWO sequential steps with `action: "exchange"` inside `effects` (Step 1: target A with `destination` = B's zone; Step 2: target B with `destination` = A's zone and `dependency: "if_previous_successful"`). NEVER split a 2-sided exchange across `costs` + `effects` (use `costs: [exchange]` strictly for `"exchange X to [do non-exchange Y]"`), NEVER use `action: "take"` for the second half of an exchange, and NEVER emit a 1-step non-self exchange. For character self-exchanges ("exchange this card / [CardName] with ...") that are not explicitly restricted to territory, ALWAYS use `destination: "in_play"` (NEVER `"territory"`), because the character can activate in either territory or battle.
26. Step-Level Optionality (`effect.is_optional` & `effect.optional_by`): Use `ability.is_optional: true` ONLY when the controller may decline the entire ability (e.g., single-step optional clauses like `"May band to Levi."` or modal `choice_group` branches). Whenever an ability mixes mandatory and optional steps, has an opponent-decided optional step, or branches via `dependency: "otherwise"`, set `ability.is_optional: false` and place `"is_optional": true` + `"optional_by": "controller" | "opponent" | "both"` directly on each optional `effects[]` step (omit or null `optional_by` when `is_optional` is `false`):
- `"Opponent may [X]. If they do not, [you may] [Y]."` -> ONE Ability (`ability.is_optional: false`, NEVER split into two unrelated abilities): Step 1 `[X]` (`is_optional: true`, `optional_by: "opponent"`), Step 2 `[Y]` (`dependency: "otherwise"`, `is_optional: true` + `optional_by: "controller"` if `"you may"`, else `is_optional: false`).
- `"You may [X]. If you do not, [mandatory Y]."` -> ONE Ability (`ability.is_optional: false`): Step 1 `[X]` (`is_optional: true`, `optional_by: "controller"`), Step 2 `[Y]` (`dependency: "otherwise"`, `is_optional: false`).
- `"Look at / Reveal ... : [If ...,] you may [Y]."` (where `"may"` is ONLY after the colon) -> `ability.is_optional: false`, Step 1 `look`/`reveal` (`is_optional: false`, `creates_context_scope: true`), Step 2 `[Y]` (`is_optional: true`, `optional_by: "controller"`).
- `"Do [X]. [If ...,] You may / Opponent may / Each player may [Y]."` (when kept in one multi-step ability) -> `ability.is_optional: false`, Step 1 `is_optional: false`, Step 2 `is_optional: true` with `optional_by: "controller" | "opponent" | "both"`.
27. Return ONLY valid JSON matching the structure.

Reference Examples:
Example 1 (Cost -> Effect + 'either' zone): "You may banish an evil card from a discard pile to discard an evil card from a Reserve. May band to a meek gold Hero."
Output:
{{
  "modifiers": [],
  "abilities": [
    {{
      "ability_id": "banish_to_discard_reserve",
      "activation_mode": "immediate",
      "is_optional": true,
      "costs": [{{ "step": 1, "action": "banish", "destination": "banish_pile", "target": {{ "alignment": "evil", "scope": ["discard_pile"], "zone_owner": "either", "count": {{ "fixed_value": 1 }} }} }}],
      "effects": [{{ "step": 2, "action": "discard", "destination": "discard_pile", "dependency": "if_previous_successful", "target": {{ "alignment": "evil", "scope": ["reserve_pile"], "zone_owner": "either", "count": {{ "fixed_value": 1 }} }} }}]
    }},
    {{
      "ability_id": "band_ability",
      "activation_mode": "immediate",
      "is_optional": true,
      "effects": [{{ "step": 1, "action": "band", "target": {{ "alignment": "good", "brigades": ["Gold"], "identifiers": ["Meek"], "target_type": "hero", "scope": ["hand", "territory"], "zone_owner": "both" }} }}]
    }}
  ]
}}

Example 2 (Protect with Structured ProtectionFilter): "Protect this character from lone Heroes and opponents' Dominants. Protect O.T. Heroes from conversion and removal from the game."
Output:
{{
  "modifiers": [],
  "abilities": [
    {{
      "ability_id": "protect_self",
      "activation_mode": "static",
      "effects": [
        {{
          "step": 1,
          "action": "protect",
          "effect_type": "ongoing",
          "duration": "permanent",
          "target": {{ "selection_mode": "automatic_self", "zone_owner": "controller", "scope": ["in_play", "set_aside"] }},
          "protection_filter": {{
            "from_harm": false,
            "actions": [],
            "except_actions": [],
            "card_sources": [
              {{ "selection_mode": "automatic_all", "alignment": "good", "target_type": "hero", "identifiers": ["lone"] }},
              {{ "selection_mode": "automatic_all", "target_type": "dominant", "zone_owner": "opponent" }}
            ],
            "qualifiers": []
          }}
        }}
      ]
    }},
    {{
      "ability_id": "protect_ot_heroes",
      "activation_mode": "static",
      "effects": [
        {{
          "step": 1,
          "action": "protect",
          "effect_type": "ongoing",
          "duration": "permanent",
          "target": {{ "selection_mode": "automatic_all", "zone_owner": "controller", "scope": ["in_play", "set_aside"], "target_type": "hero", "identifiers": ["O.T."] }},
          "protection_filter": {{
            "from_harm": false,
            "actions": ["convert", "banish"],
            "except_actions": [],
            "card_sources": [],
            "qualifiers": []
          }}
        }}
      ]
    }}
  ]
}}

Example 2 (Global Mass Effect + Modifiers): "All evil enhancement cards now in play must be discarded. Cannot be prevented, interrupted, or negated."
Output:
{{
  "modifiers": [],
  "abilities": [
    {{
      "ability_id": "discard_all_evil_enhancements",
      "activation_mode": "immediate",
      "effects": [{{ "step": 1, "action": "discard", "target": {{ "selection_mode": "automatic_all", "zone_owner": "both", "scope": ["in_play"], "alignment": "evil", "target_type": "enhancement" }} }}],
      "modifiers": [{{ "modifier_type": "cannot_be_prevented" }}, {{ "modifier_type": "cannot_be_interrupted" }}, {{ "modifier_type": "cannot_be_negated" }}]
    }}
  ]
}}

Example 3 (Conditional in battle + Target Titles): "If Nadab is in battle, you may remove all cards in battle from the game."
Output:
{{
  "modifiers": [],
  "abilities": [
    {{
      "ability_id": "banish_cards_in_battle",
      "activation_mode": "immediate",
      "is_optional": true,
      "conditions": [{{ "condition_type": "zone_check", "selector": {{ "card_titles": ["Nadab"], "scope": ["battle"] }} }}],
      "effects": [{{ "step": 1, "action": "banish", "target": {{ "selection_mode": "automatic_all", "zone_owner": "both", "scope": ["battle"] }} }}]
    }}
  ]
}},

Example 4 (Trait / Keyword Ability): "Hero has first strike ability."
Output:
{{
  "modifiers": [],
  "abilities": [
    {{
      "ability_id": "first_strike_ability",
      "activation_mode": "static",
      "effects": [
        {{
          "step": 1,
          "action": "first strike",
          "effect_type": "ongoing",
          "duration": "permanent",
          "target": {{ "selection_mode": "automatic_self", "zone_owner": "controller", "scope": ["in_play", "set_aside"], "target_type": "hero" }}
        }}
      ]
    }}
  ]
}}

Example 5 (Conceptual Identifiers + Modifier Granting): "Good Enhancements that involve music used by this card cannot be negated."
Output:
{{
  "modifiers": [],
  "abilities": [
    {{
      "ability_id": "music_enhancements_cannot_be_negated",
      "activation_mode": "static",
      "is_optional": false,
      "is_preventable": false,
      "is_interruptible": false,
      "is_negatable": false,
      "effects": [
        {{
          "step": 1,
          "action": "gain",
          "effect_type": "ongoing",
          "duration": "permanent",
          "target": {{
            "selection_mode": "automatic_all",
            "zone_owner": "controller",
            "scope": ["in_play", "set_aside"],
            "target_type": "enhancement",
            "alignment": "good",
            "identifiers": ["involve music", "used by this card"]
          }}
        }}
      ],
      "modifiers": [
        {{
          "modifier_type": "cannot_be_negated",
          "applies_to": "target_cards"
        }}
      ]
    }}
  ]
}}

Example 6 (Step-Level Optionality with Opponent Choice + Otherwise): "Opponent may underdeck an evil card from hand. If they do not, you may underdeck an evil card in their territory. May band to Levi."
Output:
{{
  "modifiers": [],
  "abilities": [
    {{
      "ability_id": "opponent_underdeck_or_controller_underdeck",
      "activation_mode": "immediate",
      "is_optional": false,
      "effects": [
        {{
          "step": 1,
          "action": "underdeck",
          "destination": "deck",
          "destination_position": "bottom",
          "is_optional": true,
          "optional_by": "opponent",
          "dependency": "always",
          "target": {{
            "selection_mode": "manual_opponent",
            "zone_owner": "opponent",
            "scope": ["hand"],
            "alignment": "evil",
            "target_type": "card",
            "count": {{ "fixed_value": 1 }}
          }}
        }},
        {{
          "step": 2,
          "action": "underdeck",
          "destination": "deck",
          "destination_position": "bottom",
          "is_optional": true,
          "optional_by": "controller",
          "dependency": "otherwise",
          "target": {{
            "selection_mode": "manual_controller",
            "zone_owner": "opponent",
            "scope": ["territory"],
            "alignment": "evil",
            "target_type": "card",
            "count": {{ "fixed_value": 1 }}
          }}
        }}
      ]
    }},
    {{
      "ability_id": "band_to_levi",
      "activation_mode": "immediate",
      "is_optional": true,
      "effects": [
        {{
          "step": 1,
          "action": "band",
          "target": {{
            "selection_mode": "manual_controller",
            "zone_owner": "both",
            "scope": ["hand", "territory"],
            "card_titles": ["Levi"],
            "count": {{ "fixed_value": 1 }}
          }}
        }}
      ]
    }}
  ]
}}"""


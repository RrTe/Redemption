import { UI_STRINGS } from "../../constants/uiStrings";

export const tooltipConfig: Record<string, string> = {
  // Action Buttons
  button_deck_smith: "Open Deck Smith (Create New Deck)",
  button_sync: "Link / Sync Local Deck Folders",
  button_reset: "Reset Local Storage & Paths",
  button_settings: "Game Settings",
  button_help: "Game Guide & Manual",
  button_exit: "Exit",
  button_exit_to_catacombs: "Exit to Deck Catacombs",
  button_exit_to_hub: "Exit to Main Hub",
  button_load: "Load Deck (JSON)",
  button_save: "Save Game",
  button_save_game: "Save Game",
  button_save_deck: "Save Deck (JSON)",
  button_share: "Share Deck (Copy Code)",
  button_load_lackey: "Import Deck (LackeyCCG)",
  button_save_lackey: "Export Deck (LackeyCCG)",
  button_deck_metrics: "Deck Metrics & Statistics",
  button_clear: "Clear Deck",
  button_battle: "Start Battle / Enter Lobby",
  button_chat: "Chat & Log",
  button_log: "Chat & Log",
  button_concede: "Concede Match",
  button_next_phase: "Next Phase",
  button_undo: "Undo Action (Long-press or Ctrl+Shift+Z for multiple)",
  
  // Game Modes
  mode_standard: UI_STRINGS.ROOM_MODE.STANDARD_TOOLTIP,
  mode_arena: UI_STRINGS.ROOM_MODE.ARENA_TOOLTIP,
  mode_sandbox: UI_STRINGS.ROOM_MODE.ARENA_TOOLTIP,
  mode_indicator_standard: UI_STRINGS.ROOM_MODE.STANDARD_TOOLTIP,
  mode_indicator_arena: UI_STRINGS.ROOM_MODE.ARENA_TOOLTIP,
  mode_indicator_sandbox: UI_STRINGS.ROOM_MODE.ARENA_TOOLTIP,

  // Sort Buttons
  sort_name_asc: "Sort Alphabetically (A to Z)",
  sort_name_desc: "Sort Alphabetically (Z to A)",
  sort_tier_desc: "Sort by Performance Tier",
  sort_format: "Sort by Deck Format",
  sort_brigade: "Sort by Primary Brigade",

  // Checkboxes
  cb_name: "Filter by Deck Name",
  cb_card: "Filter by Included Card Names",

  // Tiers
  tier_gold: "Gold Tier (High Wins)",
  tier_silver: "Silver Tier (Medium Wins)",
  tier_bronze: "Bronze Tier (Low Wins)",
  tier_stone: "Stone Tier (Unranked)",
  
  // Special Filters
  AndFilter: "Toggle AND / OR Filtering Mode",

  // Radial Menu
  activate_ability: UI_STRINGS.MANUAL_ABILITY.RADIAL_TOOLTIP,
  convert: UI_STRINGS.CONVERT.RADIAL_TOOLTIP,
  poison: UI_STRINGS.POISON.RADIAL_TOOLTIP,

  // Phase Indicator Icons
  phase_draw: UI_STRINGS.PHASE_TOOLTIPS.FORMAT(
    UI_STRINGS.PHASE_TOOLTIPS.LABELS.draw,
    UI_STRINGS.PHASE_TOOLTIPS.DESCRIPTIONS.draw,
    false,
  ),
  phase_upkeep: UI_STRINGS.PHASE_TOOLTIPS.FORMAT(
    UI_STRINGS.PHASE_TOOLTIPS.LABELS.upkeep,
    UI_STRINGS.PHASE_TOOLTIPS.DESCRIPTIONS.upkeep,
    false,
  ),
  phase_prep: UI_STRINGS.PHASE_TOOLTIPS.FORMAT(
    UI_STRINGS.PHASE_TOOLTIPS.LABELS.prep,
    UI_STRINGS.PHASE_TOOLTIPS.DESCRIPTIONS.prep,
    false,
  ),
  phase_battle: UI_STRINGS.PHASE_TOOLTIPS.FORMAT(
    UI_STRINGS.PHASE_TOOLTIPS.LABELS.battle,
    UI_STRINGS.PHASE_TOOLTIPS.DESCRIPTIONS.battle,
    false,
  ),
  phase_discard: UI_STRINGS.PHASE_TOOLTIPS.FORMAT(
    UI_STRINGS.PHASE_TOOLTIPS.LABELS.discard,
    UI_STRINGS.PHASE_TOOLTIPS.DESCRIPTIONS.discard,
    false,
  ),
};


// client/src/ui/utils/cardStatusFormatter.ts
import { UI_STRINGS } from "../../constants/uiStrings";
import { ZONES } from "../../../../shared/zones";

/**
 * Safely reads a numeric counter from either a Colyseus MapSchema or a plain object.
 */
export function getCardCounterValue(card: any, key: string): number {
  const counters = card?.counters;
  if (!counters) return 0;
  const val = typeof counters.get === "function" ? counters.get(key) : counters[key];
  const num = Number(val);
  return Number.isFinite(num) ? num : 0;
}

function hasMeekSide(card: any, repoCard?: any): boolean {
  const src = repoCard || card;
  if (!src) return false;
  if (src.IsMeek || src.is_meek) return true;
  const sidesObj = src.CardSides;
  if (
    sidesObj &&
    (sidesObj.top?.IsMeek ||
      sidesObj.bottom?.IsMeek ||
      sidesObj.top?.is_meek ||
      sidesObj.bottom?.is_meek)
  ) {
    return true;
  }
  if (Array.isArray(src.sides) && src.sides.length > 1) {
    return src.sides.some((s: any) => Boolean(s?.IsMeek ?? s?.is_meek));
  }
  return false;
}

function normalizeStr(val: any): string {
  if (Array.isArray(val)) return val.join(" / ").trim();
  return String(val ?? "").trim();
}

/**
 * Builds the ordered list of active non-default statuses on a card for display
 * in hover tooltips and the card detail popup title.
 */
export function getActiveCardStatusLabels(liveCard: any, repoCard?: any): string[] {
  if (!liveCard) return [];
  const labels: string[] = [];

  if (liveCard.isNegated) {
    labels.push(UI_STRINGS.CARD_STATUS.NEGATED);
  }

  // Converted: alignment / type / brigade differs from printed card definition
  const baseAlign = normalizeStr(repoCard?.Alignment ?? liveCard.Alignment);
  const activeAlign = normalizeStr(liveCard.inGameAlignment);
  const baseBrigade = normalizeStr(repoCard?.Brigade ?? liveCard.Brigade);
  const activeBrigade = normalizeStr(liveCard.inGameBrigade);
  const baseType = normalizeStr(repoCard?.Type ?? liveCard.Type);
  const activeType = normalizeStr(liveCard.inGameType);

  const alignChanged =
    Boolean(activeAlign) && activeAlign.toLowerCase() !== baseAlign.toLowerCase();
  const brigadeChanged =
    Boolean(activeBrigade) && activeBrigade.toLowerCase() !== baseBrigade.toLowerCase();
  const typeChanged =
    Boolean(activeType) &&
    activeType.toLowerCase() !== baseType.toLowerCase() &&
    !baseType.includes("/") &&
    !(Array.isArray(repoCard?.Type) && repoCard.Type.length > 1);

  if (alignChanged || brigadeChanged || typeChanged) {
    const parts: string[] = [];
    if (alignChanged) parts.push(activeAlign);
    if (brigadeChanged) parts.push(activeBrigade);
    if (parts.length === 0 && typeChanged) parts.push(activeType);
    labels.push(UI_STRINGS.CARD_STATUS.CONVERTED(parts.join(" ")));
  }

  const paralyzeCount = getCardCounterValue(liveCard, "paralyze");
  if (paralyzeCount > 0) {
    labels.push(UI_STRINGS.CARD_STATUS.PARALYZED(paralyzeCount));
  }

  const setAsideCount = getCardCounterValue(liveCard, "setaside");
  if (setAsideCount > 0) {
    labels.push(UI_STRINGS.CARD_STATUS.SET_ASIDE(setAsideCount));
  } else if (liveCard.zone === ZONES.SET_ASIDE || liveCard.isSetAside) {
    labels.push("Set Aside");
  }

  const poisonCount = getCardCounterValue(liveCard, "poison");
  if (poisonCount > 0) {
    labels.push(UI_STRINGS.CARD_STATUS.POISONED(poisonCount));
  }

  const diseaseCount = getCardCounterValue(liveCard, "disease");
  if (diseaseCount > 0 || liveCard.isDiseased) {
    labels.push(UI_STRINGS.CARD_STATUS.DISEASED);
  }

  if (liveCard.isFlipped && hasMeekSide(liveCard, repoCard)) {
    labels.push(UI_STRINGS.CARD_STATUS.MEEK);
  }

  if (liveCard.isProtected) {
    labels.push(UI_STRINGS.CARD_STATUS.PROTECTED);
  }

  return labels;
}

/**
 * Formats a card name with parenthesized active status labels when present.
 */
export function formatCardTitleWithStatuses(
  name: string,
  liveCard: any,
  repoCard?: any,
): string {
  const statuses = getActiveCardStatusLabels(liveCard, repoCard);
  return UI_STRINGS.CARD_STATUS.TITLE_WITH_STATUS(name, statuses);
}

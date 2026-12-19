export declare function normalizeTypeName(val: string): string;
export declare function resolveActiveSideIndex(
  card: any,
  sidesInput?: any[],
  matchesCardTypeFn?: ((sideType: string | string[], inGameType: string) => boolean) | null
): number;

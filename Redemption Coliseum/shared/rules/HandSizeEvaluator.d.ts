// shared/rules/HandSizeEvaluator.d.ts

export interface HandSizeEvaluatorOptions {
  resolveAbilities?: (templateId: string, ctx?: any) => any[];
  baseLimit?: number;
}

export function getEffectiveEndTurnHandLimit(
  state: any,
  playerOrId: string | { sessionId?: string },
  options?: HandSizeEvaluatorOptions,
): number;

export declare const HandSizeEvaluator: {
  getEffectiveEndTurnHandLimit: typeof getEffectiveEndTurnHandLimit;
};

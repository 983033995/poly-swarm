export declare function readGeminiBackendsConfig(
  target: string,
  initialize: (current: Record<string, unknown>) => Record<string, unknown>,
): { config: Record<string, unknown>; needsWrite: boolean };
export declare function writeInitialGeminiBackendsConfig(target: string, normalized: Record<string, unknown>): void;

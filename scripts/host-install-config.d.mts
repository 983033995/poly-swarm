export declare function persistentNodePath(execPath?: string): string;
export declare function readHostBackendsConfig(
  target: string,
  initialize: (current: Record<string, unknown>) => Record<string, unknown>,
): { config: Record<string, unknown>; needsWrite: boolean };
export declare function writeInitialHostBackendsConfig(target: string, normalized: Record<string, unknown>): void;

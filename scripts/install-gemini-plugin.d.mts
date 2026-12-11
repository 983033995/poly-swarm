export declare function installGeminiPlugin(options?: {
  root?: string;
  home?: string;
  platform?: NodeJS.Platform;
  domain?: string;
  userId?: number;
  env?: NodeJS.ProcessEnv;
  runCommand?: (command: string, args: readonly string[]) => unknown;
  isListening?: (address: string | { host: string; port: number }) => Promise<boolean> | boolean;
  delay?: (ms: number) => Promise<unknown>;
  log?: (line: string) => void;
}): Promise<void>;

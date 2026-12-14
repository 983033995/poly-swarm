export declare function installWorkbuddyPlugin(options: {
  root?: string;
  home: string;
  platform?: NodeJS.Platform;
  runCommand?: (command: string, args: readonly string[]) => unknown;
  log?: (line: string) => void;
}): Promise<void>;

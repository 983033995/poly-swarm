import { runPostInvocationHookCli } from "./hook.js";
import { runNativeHookCli } from "./native_hook.js";

const mode = process.argv[2];
if (mode === "--native-codex") {
  void runNativeHookCli("codex");
} else if (mode === "--native-antigravity" || mode === "--native-agy") {
  void runNativeHookCli("antigravity");
} else {
  void runPostInvocationHookCli();
}

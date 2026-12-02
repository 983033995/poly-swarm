import type { BackendId } from "./types.js";

/** Infer the canonical upstream vendor family from a backend id and model name. */
export function inferVendorFamily(backend: BackendId, model?: string | null): string {
  if (backend === "mock") return "mock";
  if (backend === "claude-code") return "anthropic";
  if (backend.startsWith("custom:")) {
    const modelId = model?.trim().toLowerCase().split("/").at(-1) ?? "";
    if (modelId.startsWith("claude-")) return "anthropic";
    if (modelId.startsWith("gpt-") || /^o[134](?:$|[-_])/.test(modelId) || /(^|[-_])codex(?:$|[-_])/.test(modelId)) return "openai";
    if (modelId.startsWith("gemini-")) return "google";
    if (modelId.startsWith("grok-")) return "xai";
    if (modelId.includes("deepseek")) return "deepseek";
    return backend;
  }
  const id = model?.trim().toLowerCase().split("/").at(-1) || backend;
  if (/^(gpt-|o[134]|codex)/.test(id)) return "openai";
  if (id.startsWith("claude-")) return "anthropic";
  if (id === "agy" || id.startsWith("gemini-")) return "google";
  if (id === "grok" || id.startsWith("grok-")) return "xai";
  if (id.startsWith("deepseek-") || (backend === "qoder" && id === "dfmodel")) return "deepseek";
  if (/^(kimi-|moonshot-)/.test(id)) return "moonshot";
  if (/^(hy4|hunyuan)/.test(id)) return "tencent";
  if (id.startsWith("qwen")) return "alibaba";
  if (id.startsWith("glm")) return "zhipu";
  if (
    id === "trae" ||
    id.startsWith("trae-") ||
    id.startsWith("doubao-") ||
    id.startsWith("seed-") ||
    (backend === "trae" && id === "auto")
  ) {
    return "bytedance";
  }
  if (id.startsWith("minimax")) return "minimax";
  if (id === "mock") return "mock";
  return backend;
}

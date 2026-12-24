import {
  isEastAsianAvatarId,
  STUDIO_CLASSIC_AVATAR_IDS,
  type StudioClassicAvatarId,
} from "../shared/avatars.js";
import type { BackendId, StaffAvatarId, StaffRosterMember, WorkerRole, WorkerSummary } from "../shared/types.js";
import { nativeHostLabel, type NativeExecution } from "../shared/native.js";
import { BRAND_LOGO_URI } from "./assets_inline.generated.js";
import { VENDOR_BUILDING_URIS } from "./assets_3d.generated.js";
import { EAST_ASIAN_AVATAR_URIS } from "./avatars_east_asian.js";
import { getLanguage } from "./i18n.js";
import { esc } from "./markdown.js";
import { duplicateWorkerDisplayNames, workerAvatarId, workerDisplayName, workerHeadingLabel, workerTitleWithSeat } from "./swarm_view_model.js";
import coordinatorAvatarUri from "./assets/coordinator-avatar.webp";
import userAvatarUri from "./assets/user-avatar.webp";

export function chatIdentityAvatarDataUri(identity: "coordinator" | "user"): string {
  return identity === "coordinator" ? coordinatorAvatarUri : userAvatarUri;
}

export function renderChatIdentityAvatar(identity: "coordinator" | "user", size = 34): string {
  const src = chatIdentityAvatarDataUri(identity);
  const brand = identity === "coordinator" ? "#a482bf" : "#75a28b";
  return `<span class="employee-avatar-wrap" style="--brand:${brand};width:${size}px;height:${size}px" aria-hidden="true"><img class="employee-avatar-img" src="${esc(src)}" width="${size}" height="${size}" alt="" draggable="false" /></span>`;
}

export const BACKEND_COLORS: Record<string, string> = {
  codex: "#C85A32",
  cursor: "#D97706",
  grok: "#2F7D4C",
  agy: "#2B6CB0",
  "claude-code": "#D97757",
  codebuddy: "#0F766E",
  opencode: "#B45309",
  qoder: "#576574",
  trae: "#0EA5A4",
  mock: "#78716C",
};

/** Deterministic, coordinated palette for dynamically registered `custom:*` backends. */
const CUSTOM_BACKEND_COLORS: readonly string[] = [
  "#7C5C9E", "#3F7C8A", "#9A6B3F", "#4F7A4B", "#8A5470", "#5A6B9C", "#8C6A2F", "#467C6A",
];

const TRAE_BUILDING_URI = "data:image/svg+xml," + encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160">
  <defs>
    <linearGradient id="roof" x2="1" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#c1fff0"/><stop offset="1" stop-color="#46dace"/>
    </linearGradient>
    <linearGradient id="front" x2="0" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#218e92"/><stop offset="1" stop-color="#10444d"/>
    </linearGradient>
    <linearGradient id="side" x2="1" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#176069"/><stop offset="1" stop-color="#092a36"/>
    </linearGradient>
  </defs>
  <ellipse cx="81" cy="139" rx="69" ry="13" fill="#083139" opacity=".35"/>
  <path d="M12 121l68-32 68 32v9l-68 31-68-31z" fill="#173c46"/>
  <path d="M12 121l68-32 68 32-68 31z" fill="#569998"/>
  <path d="M22 121l58-27 58 27-58 26z" fill="#0b535c" stroke="#82f3d8" stroke-width="1.3"/>
  <path d="M34 60l46 21v55l-46-21z" fill="url(#front)"/>
  <path d="M80 81l46-21v55l-46 21z" fill="url(#side)"/>
  <path d="M34 60l46-22 46 22-46 21z" fill="url(#roof)"/>
  <path d="M51 32l29 14v33L51 65z" fill="url(#front)"/>
  <path d="M80 46l29-14v33L80 79z" fill="url(#side)"/>
  <path d="M51 32l29-14 29 14-29 14z" fill="url(#roof)" stroke="#c4fff1" stroke-width="1.2"/>
  <path d="M61 32l19 9 19-9-19-9z" fill="#169b98" opacity=".65"/>
  <path d="M71 31l9-4 10 5-3 1-4-2-6 3-3-1 6-3-4 2z" fill="#edfffa"/>
  <g fill="none" stroke="#82f3d8" stroke-width="2.1" opacity=".84">
    <path d="M57 43l16 8m-16 1l16 8m-16 1l16 8M87 51l16-8m-16 17l16-8m-16 17l16-8"/>
    <path d="M41 74l32 15M41 83l32 15M41 92l32 15M41 101l32 15M87 89l32-15M87 98l32-15M87 107l32-15M87 116l32-15"/>
  </g>
  <path d="M80 82v54M51 33v32M34 61v54m92-54v54" fill="none" stroke="#9dfde6" stroke-width="1" opacity=".55"/>
  <path d="M63 115l12 6v12l-12-6z" fill="#092e3a" stroke="#85e0ca"/>
</svg>`.trim());

/** Inline-only Claude Code building. No external or binary assets. */
const CLAUDE_CODE_BUILDING_URI = "data:image/svg+xml," + encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160">
  <defs>
    <linearGradient id="cc-roof" x2="1" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#ffd9c9"/><stop offset="1" stop-color="#d97757"/>
    </linearGradient>
    <linearGradient id="cc-front" x2="0" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#c26343"/><stop offset="1" stop-color="#7d3524"/>
    </linearGradient>
    <linearGradient id="cc-side" x2="1" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#9c4830"/><stop offset="1" stop-color="#5c2418"/>
    </linearGradient>
  </defs>
  <ellipse cx="80" cy="140" rx="66" ry="12" fill="#5c2418" opacity=".3"/>
  <path d="M14 120l66-31 66 31v9l-66 30-66-30z" fill="#63291b"/>
  <path d="M14 120l66-31 66 31-66 30z" fill="#b25b3d"/>
  <path d="M24 120l56-26 56 26-56 25z" fill="#7d3524" stroke="#f2b295" stroke-width="1.2"/>
  <path d="M36 62l44 20v54l-44-20z" fill="url(#cc-front)"/>
  <path d="M80 82l44-20v54l-44 20z" fill="url(#cc-side)"/>
  <path d="M36 62l44-21 44 21-44 20z" fill="url(#cc-roof)"/>
  <path d="M55 34l25 12v32L55 66z" fill="url(#cc-front)"/>
  <path d="M80 46l25-12v32l-25 12z" fill="url(#cc-side)"/>
  <path d="M55 34l25-12 25 12-25 12z" fill="url(#cc-roof)" stroke="#ffd9c9" stroke-width="1.2"/>
  <path d="M72 38l8-4 8 4-8 4z" fill="#fff3ec" opacity=".9"/>
  <g fill="none" stroke="#f2b295" stroke-width="2" opacity=".8">
    <path d="M44 76l30 14M44 85l30 14M44 94l30 14M44 103l30 14M86 90l30-14M86 99l30-14M86 108l30-14M86 117l30-14"/>
  </g>
  <path d="M80 82v54M36 62v54m88-54v54" fill="none" stroke="#ffd0bb" stroke-width="1" opacity=".5"/>
  <path d="M64 116l12 6v12l-12-6z" fill="#5c2418" stroke="#e9a98d"/>
</svg>`.trim());

/** Neutral inline fallback building for any dynamically registered `custom:*` backend. */
const CUSTOM_BUILDING_URI = "data:image/svg+xml," + encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160">
  <defs>
    <linearGradient id="cu-roof" x2="1" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#e0e7f5"/><stop offset="1" stop-color="#8f9bb2"/>
    </linearGradient>
    <linearGradient id="cu-front" x2="0" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#6b7891"/><stop offset="1" stop-color="#39435a"/>
    </linearGradient>
    <linearGradient id="cu-side" x2="1" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#4c5670"/><stop offset="1" stop-color="#2b3347"/>
    </linearGradient>
  </defs>
  <ellipse cx="80" cy="140" rx="64" ry="11" fill="#2b3347" opacity=".3"/>
  <path d="M16 121l64-30 64 30v8l-64 29-64-29z" fill="#39435a"/>
  <path d="M16 121l64-30 64 30-64 29z" fill="#8791a6"/>
  <path d="M27 121l53-25 53 25-53 24z" fill="#4c5670" stroke="#cbd4e4" stroke-width="1.1"/>
  <path d="M40 65l40 18v52l-40-18z" fill="url(#cu-front)"/>
  <path d="M80 83l40-18v52l-40 18z" fill="url(#cu-side)"/>
  <path d="M40 65l40-19 40 19-40 18z" fill="url(#cu-roof)"/>
  <path d="M61 39l19 9v30l-19-9z" fill="url(#cu-front)"/>
  <path d="M80 48l19-9v30l-19 9z" fill="url(#cu-side)"/>
  <path d="M61 39l19-9 19 9-19 9z" fill="url(#cu-roof)" stroke="#e0e7f5" stroke-width="1.1"/>
  <g fill="none" stroke="#cbd4e4" stroke-width="1.9" opacity=".78">
    <path d="M47 77l27 12M47 86l27 12M47 95l27 12M47 104l27 12M86 89l27-12M86 98l27-12M86 107l27-12M86 116l27-12"/>
  </g>
  <path d="M80 83v52M40 65v52m80-52v52" fill="none" stroke="#e0e7f5" stroke-width="1" opacity=".5"/>
  <path d="M68 117l12 6v11l-12-6z" fill="#2b3347" stroke="#cbd4e4"/>
</svg>`.trim());

/** Small inline badge used as a logo stand-in for backends without a bitmap logo. */
export function renderBackendLogoDataUri(backend: BackendId | string): string {
  return backend === "claude-code" || String(backend).startsWith("custom:")
    ? "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect x="4" y="4" width="40" height="40" rx="11" fill="${color(backend)}"/><path d="M14 33V15h7l3 9 3-9h7v18h-6v-9l-4 9h-1l-4-9v9z" fill="#fff" opacity=".92"/></svg>`)
    : "";
}

const STUDIO_CHAR_IDS: readonly StudioClassicAvatarId[] = STUDIO_CLASSIC_AVATAR_IDS;

export interface StudioAssetsBundle {
  bgUri: string;
  avatars: Record<string, string>;
  deskGifs: Record<string, string>;
  deskStaticUris: Record<string, string>;
}

let registeredStudioAssets: StudioAssetsBundle | null = null;
let registeredEmployeeAvatarAssets: Record<string, string> | null = null;

/**
 * Registers the full 3D studio bundle for workbench views.
 * Compact inline surfaces can register employee portraits separately and fall back for other assets.
 */
export function registerStudioAssets(assets: StudioAssetsBundle | null): StudioAssetsBundle | null {
  const prev = registeredStudioAssets;
  registeredStudioAssets = assets;
  return prev;
}

/** Registers only the employee portraits for compact surfaces that omit the full studio bundle. */
export function registerEmployeeAvatarAssets(avatars: Record<string, string> | null): Record<string, string> | null {
  const previous = registeredEmployeeAvatarAssets;
  registeredEmployeeAvatarAssets = avatars;
  return previous;
}

const CLASSIC_FALLBACK_STYLE: Record<StudioClassicAvatarId, { bg: string; accent: string; initial: string }> = {
  aria: { bg: "#5b5bd6", accent: "#c7d2fe", initial: "A" },
  leo: { bg: "#c2632b", accent: "#fed7aa", initial: "L" },
  theo: { bg: "#0f766e", accent: "#99f6e4", initial: "T" },
  jules: { bg: "#be185d", accent: "#fbcfe8", initial: "J" },
  mia: { bg: "#1d4ed8", accent: "#bfdbfe", initial: "M" },
};

const CLASSIC_FALLBACK_AVATAR_URIS: Record<StudioClassicAvatarId, string> = {
  aria: makeClassicFallbackAvatarUri("aria"),
  leo: makeClassicFallbackAvatarUri("leo"),
  theo: makeClassicFallbackAvatarUri("theo"),
  jules: makeClassicFallbackAvatarUri("jules"),
  mia: makeClassicFallbackAvatarUri("mia"),
};

function makeClassicFallbackAvatarUri(id: StudioClassicAvatarId): string {
  const meta = CLASSIC_FALLBACK_STYLE[id];
  return "data:image/svg+xml," + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="18" fill="${meta.bg}"/><circle cx="32" cy="24" r="10" fill="${meta.accent}" opacity="0.92"/><path d="M16 52c2-9 9-14 16-14s14 5 16 14" fill="${meta.accent}" opacity="0.88"/><text x="32" y="28" text-anchor="middle" font-family="system-ui,sans-serif" font-size="12" font-weight="700" fill="${meta.bg}">${meta.initial}</text></svg>`,
  );
}

const STUDIO_BG_FALLBACK_URI = "data:image/svg+xml," + encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120"><defs><linearGradient id="sb" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#2a2438"/><stop offset="100%" stop-color="#1b1826"/></linearGradient></defs><rect width="320" height="120" fill="url(#sb)"/><rect y="88" width="320" height="32" fill="#242032" opacity="0.9"/><line x1="0" y1="88" x2="320" y2="88" stroke="#4c4368" stroke-width="1"/></svg>`,
);

function hash(text: string): number {
  let n = 2166136261;
  for (let i = 0; i < text.length; i += 1) n = Math.imul(n ^ text.charCodeAt(i), 16777619);
  return Math.abs(n >>> 0);
}

function color(backend: string): string {
  const id = String(backend);
  if (Object.hasOwn(BACKEND_COLORS, id)) return esc(BACKEND_COLORS[id]!);
  if (id.startsWith("custom:")) {
    return esc(CUSTOM_BACKEND_COLORS[hash(id) % CUSTOM_BACKEND_COLORS.length]!);
  }
  return esc(BACKEND_COLORS.mock!);
}

/** Public, escaped brand colour; safe for any unknown or custom backend id. */
export function backendColor(backend: BackendId | string): string {
  return color(String(backend));
}

function pickStudioCharId(params: {
  avatar?: StaffAvatarId | string | null;
  backend: string;
  model?: string | null;
  name?: string | null;
  role?: WorkerRole;
}): StudioClassicAvatarId {
  if (params.avatar && STUDIO_CHAR_IDS.includes(params.avatar as StudioClassicAvatarId)) {
    return params.avatar as StudioClassicAvatarId;
  }
  const nameKey = (params.name ?? "").trim().toLowerCase();
  for (const id of STUDIO_CHAR_IDS) {
    if (nameKey === id || nameKey.includes(id)) return id;
  }
  if (nameKey.includes("arch") || nameKey.includes("plan")) return "aria";
  if (nameKey.includes("fe") || nameKey.includes("ui") || nameKey.includes("design") || params.backend === "codebuddy") {
    return "jules";
  }
  if (params.role === "verifier" || nameKey.includes("review") || nameKey.includes("verify")) return "theo";
  if (params.role === "researcher" || nameKey.includes("research") || nameKey.includes("explore")) return "mia";
  if (params.backend === "codex" && (nameKey === "" || nameKey.includes("be") || nameKey.includes("author"))) {
    return nameKey && hash(nameKey) % 2 === 1 ? "aria" : "leo";
  }
  const idx = hash(`${params.name ?? ""}:${params.backend}:${params.model ?? ""}:${params.role ?? ""}`) % STUDIO_CHAR_IDS.length;
  return STUDIO_CHAR_IDS[idx]!;
}

function pickBuildingUri(backend: string): string {
  const id = String(backend);
  if (id === "trae") return TRAE_BUILDING_URI;
  if (id === "claude-code") return CLAUDE_CODE_BUILDING_URI;
  if (id.startsWith("custom:")) return CUSTOM_BUILDING_URI;
  return VENDOR_BUILDING_URIS[id] ?? VENDOR_BUILDING_URIS.codex!;
}

export function renderBrandLogoSvg(size = 28): string {
  const s = Math.max(16, Math.min(64, size));
  return `<img class="brand-logo" src="${BRAND_LOGO_URI}" width="${s}" height="${s}" alt="" aria-hidden="true" draggable="false" />`;
}

interface EmployeeAvatarIdentity {
  backend: BackendId | string;
  avatar?: StaffAvatarId | string | null;
  model?: string | null;
  name?: string | null;
  role?: WorkerRole;
}

export function employeeAvatarDataUri(params: EmployeeAvatarIdentity): string {
  if (isEastAsianAvatarId(params.avatar)) {
    return EAST_ASIAN_AVATAR_URIS[params.avatar];
  }
  const charId = pickStudioCharId({
    avatar: params.avatar,
    backend: String(params.backend),
    model: params.model,
    name: params.name,
    role: params.role,
  });
  const studio = registeredEmployeeAvatarAssets ?? registeredStudioAssets?.avatars;
  return studio?.[charId] ?? studio?.aria ?? CLASSIC_FALLBACK_AVATAR_URIS[charId];
}

export function renderEmployeeAvatarSvg(params: EmployeeAvatarIdentity & {
  size?: number;
  animated?: boolean;
  badgeText?: string | null;
}): string {
  const size = Math.max(20, Math.min(160, params.size ?? 48));
  const brand = color(params.backend);
  const uri = employeeAvatarDataUri(params);
  const cls = [
    "employee-avatar-wrap",
    params.animated ? "is-animated" : "",
    params.badgeText ? "has-avatar-badge" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const badge = params.badgeText
    ? `<span class="avatar-subbadge">${esc(params.badgeText)}</span>`
    : "";
  return `<span class="${cls}" style="--brand:${brand};width:${size}px;height:${size}px" role="img" aria-label="${esc(params.backend)} ${esc(params.role ?? "worker")}"><img class="employee-avatar-img" src="${uri}" width="${size}" height="${size}" alt="${esc(params.name ?? params.backend)}" draggable="false" />${badge}</span>`;
}

export function renderVendorBuildingSvg(backend: BackendId | string, size = 56): string {
  const s = Math.max(24, Math.min(144, size));
  const brand = color(String(backend));
  const uri = pickBuildingUri(String(backend));
  return `<span class="vendor-building-wrap" style="--brand:${brand};width:${s}px;height:${s}px" aria-hidden="true"><img class="vendor-building" src="${uri}" width="${s}" height="${s}" alt="" draggable="false" /></span>`;
}

function renderStatusBubble(state: WorkerSummary["state"], labelText: string): string {
  if (state === "working") {
    return `<span class="studio-bubble is-working" aria-label="${esc(labelText)}"><span class="studio-dot-spinner" aria-hidden="true"><i></i><i></i><i></i><i></i></span></span>`;
  }
  if (state === "error") {
    return `<span class="studio-bubble is-error" aria-label="${esc(labelText)}"><span class="studio-bubble-err">!</span></span>`;
  }
  return `<span class="studio-bubble is-ok" aria-label="${esc(labelText)}"><span class="studio-bubble-ok">✓</span></span>`;
}

export function renderMiniOfficeSvg(
  workers: Array<Pick<WorkerSummary, "name" | "backend" | "model" | "role" | "state" | "staff_id" | "display_name" | "staff_avatar"> & { needs_handoff?: number }>,
  options: { empty?: boolean; compact?: boolean; animated?: boolean; statusTexts?: Record<string, string>; selectedName?: string | null; selectedNativeId?: string | null; nativeExecutions?: readonly NativeExecution[]; staffRoster?: readonly StaffRosterMember[] | null } = {},
): string {
  const studio = registeredStudioAssets;
  const bgUri = studio?.bgUri || STUDIO_BG_FALLBACK_URI;
  // The studio has six desks. Keep both kinds visible; the list below holds every seat.
  const nativeExecutions = (options.nativeExecutions ?? []).slice(0, 6 - Math.min(3, workers.length));
  if (options.empty || (workers.length === 0 && nativeExecutions.length === 0)) {
    return `<div class="studio-stage is-empty" role="region" aria-label="Studio Workspace">
      <img class="studio-backdrop" src="${bgUri}" alt="Warm studio room" draggable="false" />
      <div class="studio-empty-pill">${getLanguage() === "en" ? "No external or native seats in this session" : "当前会话没有外部或原生席位"}</div>
    </div>`;
  }
  const people = workers.slice(0, 6 - nativeExecutions.length);
  const count = people.length + nativeExecutions.length;
  const usedChars = new Set<StudioClassicAvatarId>();
  const animated = options.animated !== false;
  const dups = duplicateWorkerDisplayNames(people, options.staffRoster);
  const workerSeats = people
    .map((w, idx) => {
      const brand = color(w.backend);
      const disp = workerDisplayName(w, options.staffRoster);
      const seatLabel = workerHeadingLabel(w, options.staffRoster, dups);
      const seatTitle = workerTitleWithSeat(w, options.staffRoster);
      const avatarId = workerAvatarId(w, options.staffRoster);
      let charId = pickStudioCharId({
        backend: String(w.backend),
        avatar: avatarId,
        model: w.model,
        name: disp,
        role: w.role,
      });
      if (usedChars.has(charId) && usedChars.size < STUDIO_CHAR_IDS.length) {
        const nextUnused = STUDIO_CHAR_IDS.find((candidate) => !usedChars.has(candidate));
        if (nextUnused) charId = nextUnused;
      }
      usedChars.add(charId);
      const deskUri = animated
        ? (studio?.deskGifs[charId] ?? studio?.deskStaticUris[charId])
        : (studio?.deskStaticUris[charId] ?? studio?.deskGifs[charId]);
      const gifOrStaticUri = deskUri ?? employeeAvatarDataUri({
        backend: String(w.backend),
        avatar: avatarId,
        model: w.model,
        name: disp,
        role: w.role,
      });
      const stateLabel = options.statusTexts?.[w.name] ?? (w.state === "working" ? "执行中" : w.state === "error" ? "异常" : "待命");
      const activeCls = options.selectedName === w.name ? " is-selected" : "";
      const animCls = animated ? " is-animated" : "";
      return `<button type="button" class="studio-seat is-${esc(w.state)}${activeCls}${animCls}" style="--brand:${brand};--seat-idx:${idx}" data-seat-source="external" data-action="studio-peek-worker" data-worker="${esc(w.name)}" title="${esc(seatTitle)} · ${esc(w.backend)}">
        ${renderStatusBubble(w.state, stateLabel)}
        <span class="studio-desk-wrap"><img class="studio-desk-gif" src="${gifOrStaticUri}" alt="${esc(seatLabel)}" draggable="false" /></span>
        <span class="studio-seat-name"><em></em><span>${esc(seatLabel)}</span></span>
      </button>`;
    })
    .join("");
  const nativeSeats = nativeExecutions.map((execution, nativeIdx) => {
    const backend = execution.host === "antigravity" || execution.host === "gemini-app" ? "agy" : execution.host;
    const host = nativeHostLabel(execution.host);
    const name = execution.name.trim() || execution.agent_id || (getLanguage() === "en" ? "Unnamed native seat" : "未命名原生子席");
    const status = execution.state === "running" ? "working"
      : execution.state === "reserved" ? "waiting"
        : execution.state === "failed" || execution.state === "disconnected" ? "error" : "stopped";
    const statusText = getLanguage() === "en"
      ? ({ reserved: "Registered", running: "Running", stopped: "Stopped", completed: "Completed", cancelled: "Cancelled", failed: "Failed", disconnected: "Disconnected", unconfirmed: "Outcome unverified" } as const)[execution.state]
      : ({ reserved: "已登记", running: "执行中", stopped: "已停止", completed: "已完成", cancelled: "已取消", failed: "失败", disconnected: "连接中断", unconfirmed: "结果未核实" } as const)[execution.state];
    const origin = execution.origin === "delegated"
      ? (getLanguage() === "en" ? "Poly Swarm delegated" : "Poly Swarm 委派")
      : (getLanguage() === "en" ? "Host observed" : "宿主发现");
    const source = execution.source === "host_hook" ? "Hook" : (getLanguage() === "en" ? "Host report" : "主 Agent 自报");
    const charId = pickStudioCharId({ backend, model: execution.actual_model ?? execution.requested_model, name });
    const uniqueCharId = usedChars.has(charId) && usedChars.size < STUDIO_CHAR_IDS.length
      ? STUDIO_CHAR_IDS.find((candidate) => !usedChars.has(candidate)) ?? charId
      : charId;
    usedChars.add(uniqueCharId);
    const deskUri = animated
      ? (studio?.deskGifs[uniqueCharId] ?? studio?.deskStaticUris[uniqueCharId])
      : (studio?.deskStaticUris[uniqueCharId] ?? studio?.deskGifs[uniqueCharId]);
    const imageUri = deskUri ?? employeeAvatarDataUri({ backend, model: execution.actual_model ?? execution.requested_model, name });
    const activeCls = options.selectedNativeId === execution.id ? " is-selected" : "";
    const animCls = animated ? " is-animated" : "";
    const idx = people.length + nativeIdx;
    return `<button type="button" class="studio-seat native-studio-seat is-${status}${activeCls}${animCls}" style="--brand:${color(backend)};--seat-idx:${idx}" data-seat-source="native" data-seat-id="native:${esc(execution.id)}" data-action="open-native-detail" data-native-id="${esc(execution.id)}" title="${esc(name)} · ${esc(host)} · ${esc(source)} · ${esc(origin)} · ${esc(statusText)}">
      ${execution.state === "unconfirmed" || execution.state === "cancelled" || execution.state === "stopped" || execution.state === "reserved"
        ? `<span class="studio-bubble is-neutral" aria-label="${esc(statusText)}">${execution.state === "reserved" ? "…" : execution.state === "cancelled" ? "×" : "■"}</span>`
        : renderStatusBubble(status, statusText)}
<span class="studio-desk-wrap"><img class="studio-desk-gif" src="${imageUri}" alt="${esc(name)}" draggable="false" /></span>
<span class="studio-seat-name"><em></em><span>${getLanguage() === "en" ? "Native" : "原生"} · ${esc(name)} · ${esc(host)}</span></span>
</button>`;
  }).join("");
  return `<div class="studio-stage count-${Math.min(count, 6)}" role="group" aria-label="Studio Office">
    <img class="studio-backdrop" src="${bgUri}" alt="" aria-hidden="true" draggable="false" />
    <div class="studio-seats">${workerSeats}${nativeSeats}</div>
  </div>`;
}

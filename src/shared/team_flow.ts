import type {
  BuiltinRealBackendId,
  CouncilMode,
  CouncilResolution,
  CouncilSeatCandidate,
  HostClientKind,
  HostContext,
  RealBackendId,
  StaffRosterMember,
  TeamFlowMode,
  TeamFlowModeConfig,
  TeamFlowProfile,
  TeamFlowSlotRef,
  WorkerRole,
} from "./types.js";
import { isReadonlyBuiltinIdentity } from "./role_skills.js";
import { inferVendorFamily } from "./vendor_family.js";

const BUILTIN_REAL_BACKENDS = new Set<BuiltinRealBackendId>([
  "agy", "claude-code", "codex", "cursor", "grok", "opencode", "qoder", "codebuddy", "trae",
]);

const NON_STRICT_READONLY_BACKENDS = new Set<string>(["opencode", "claude-code"]);

export function defaultBackendSupportsStrictReadonly(
  backend: RealBackendId,
  customAgents?: readonly { id: string; supports_strict_readonly?: boolean }[],
): boolean {
  if (NON_STRICT_READONLY_BACKENDS.has(backend)) return false;
  if (backend.startsWith("custom:")) {
    return customAgents?.find((item) => item.id === backend)?.supports_strict_readonly === true;
  }
  return BUILTIN_REAL_BACKENDS.has(backend as BuiltinRealBackendId);
}

export function isStrictReadonlyBackendFromHealth(
  backend: RealBackendId,
  health?: { supports_strict_readonly?: number | null } | null,
  customAgents?: readonly { id: string; supports_strict_readonly?: boolean }[],
  registryCheck?: (id: RealBackendId) => boolean,
): boolean {
  if (backend === "opencode") return false;
  if (health) return health.supports_strict_readonly === 1;
  if (registryCheck) return registryCheck(backend);
  return defaultBackendSupportsStrictReadonly(backend, customAgents);
}

function isRealBackendId(value: string): value is RealBackendId {
  return BUILTIN_REAL_BACKENDS.has(value as BuiltinRealBackendId) || /^custom:[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

const FLOW_MODES: readonly TeamFlowMode[] = ["economy", "balanced", "rigorous"];

function normOpt(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function seatVendorFamily(seat: Pick<CouncilSeatCandidate, "backend" | "model" | "vendor_family">): string {
  return seat.vendor_family ?? inferVendorFamily(seat.backend, seat.model);
}

export function slotRefFromRosterMember(member: StaffRosterMember): TeamFlowSlotRef {
  return {
    staff_id: member.id,
    backend: member.backend,
    company_id: normOpt(member.company_id),
    model: normOpt(member.model),
    effort: normOpt(member.effort),
  };
}

export function rosterMemberToCouncilCandidate(member: StaffRosterMember): CouncilSeatCandidate {
  const model = normOpt(member.model);
  return {
    staff_id: member.id,
    name: member.name,
    backend: member.backend,
    company_id: normOpt(member.company_id),
    role: member.role,
    capability: member.capability,
    model,
    effort: normOpt(member.effort),
    vendor_family: inferVendorFamily(member.backend, model),
  };
}

export function sameTeamFlowSlot(a: TeamFlowSlotRef, b: TeamFlowSlotRef): boolean {
  if (a.staff_id && b.staff_id && a.staff_id === b.staff_id) return true;
  return (
    a.backend === b.backend &&
    normOpt(a.company_id) === normOpt(b.company_id) &&
    normOpt(a.model) === normOpt(b.model) &&
    normOpt(a.effort) === normOpt(b.effort)
  );
}

export function matchesTeamFlowSlot(
  seat: Pick<CouncilSeatCandidate, "staff_id" | "backend" | "company_id" | "model" | "effort">,
  slot: TeamFlowSlotRef,
): boolean {
  if (slot.staff_id && seat.staff_id === slot.staff_id) return true;
  if (slot.staff_id && seat.staff_id !== slot.staff_id) return false;
  if (seat.backend !== slot.backend) return false;
  if (normOpt(seat.company_id) !== normOpt(slot.company_id)) return false;
  const slotModel = normOpt(slot.model);
  if (slotModel !== null && normOpt(seat.model) !== slotModel) return false;
  const slotEffort = normOpt(slot.effort);
  if (slotEffort !== null && normOpt(seat.effort) !== slotEffort) return false;
  return true;
}

function effortScore(effort: string | null | undefined): number {
  switch (effort?.trim().toLowerCase()) {
    case "ultra":
    case "max":
      return 4;
    case "xhigh":
      return 3;
    case "high":
      return 2;
    case "medium":
      return 1;
    default:
      return 0;
  }
}

function isLowCostHint(member: StaffRosterMember): number {
  const model = (member.model || "").toLowerCase();
  if (model.includes("flash") || model.includes("lite") || model.includes("mini") || member.backend === "codebuddy" || member.backend === "qoder") {
    return 0;
  }
  if (member.backend === "opencode" || member.backend === "trae") return 1;
  return 2;
}

function dedupeSlots(slots: readonly TeamFlowSlotRef[]): TeamFlowSlotRef[] {
  const out: TeamFlowSlotRef[] = [];
  for (const raw of slots) {
    const clean: TeamFlowSlotRef = {
      ...(normOpt(raw.staff_id) ? { staff_id: normOpt(raw.staff_id) } : {}),
      backend: raw.backend,
      company_id: normOpt(raw.company_id),
      model: normOpt(raw.model),
      effort: normOpt(raw.effort),
    };
    if (!out.some((existing) => sameTeamFlowSlot(existing, clean))) {
      out.push(clean);
    }
  }
  return out;
}

const VERIFIER_BUILTIN_IDENTITIES = new Set([
  "verifier",
  "sec-auditor",
  "perf-reviewer",
  "qa-challenger",
]);

export function isFormalReviewerRole(role: WorkerRole): boolean {
  return role === "verifier";
}

export function resolveStaffEffectiveRole(
  member: Pick<StaffRosterMember, "role" | "identity_id">,
  identities?: Record<string, { enabled?: boolean; base_role?: WorkerRole } | undefined> | null,
): WorkerRole {
  if (member.role === "verifier" || member.role === "researcher") {
    return member.role;
  }
  const id = member.identity_id?.trim();
  if (!id || !isReadonlyBuiltinIdentity(id)) {
    return member.role;
  }
  if (identities) {
    const tpl = identities[id];
    if (!tpl?.enabled) return member.role;
    return tpl.base_role === "verifier" || tpl.base_role === "researcher" ? tpl.base_role : "verifier";
  }
  return VERIFIER_BUILTIN_IDENTITIES.has(id) ? "verifier" : "researcher";
}

export function buildDefaultTeamFlowProfile(
  roster: readonly StaffRosterMember[] = [],
  identities?: Record<string, { enabled?: boolean; base_role?: WorkerRole } | undefined> | null,
): TeamFlowProfile {
  const enabled = roster.filter((m) => m.enabled);
  const roleOf = (m: StaffRosterMember) => resolveStaffEffectiveRole(m, identities);
  const writers = enabled.filter((m) => {
    const role = roleOf(m);
    return role === "author" || role === "worker";
  });
  const reviewers = enabled.filter((m) => isFormalReviewerRole(roleOf(m)));
  const councilOrdered = [...enabled].sort((a, b) => {
    const rank = (m: StaffRosterMember) => {
      const role = roleOf(m);
      return m.capability === "architect" ? 0 : role === "verifier" ? 1 : role === "researcher" ? 2 : 3;
    };
    return rank(a) - rank(b);
  });

  const makeMode = (mode: TeamFlowMode): TeamFlowModeConfig => {
    const modeWriters = [...writers];
    if (mode === "economy") {
      modeWriters.sort((a, b) => isLowCostHint(a) - isLowCostHint(b) || effortScore(a.effort) - effortScore(b.effort));
    } else if (mode === "rigorous") {
      modeWriters.sort((a, b) => effortScore(b.effort) - effortScore(a.effort));
    }
    const modeReviewers = [...reviewers];
    if (mode === "rigorous") {
      modeReviewers.sort((a, b) => effortScore(b.effort) - effortScore(a.effort));
    }
    return {
      council_enabled: mode === "rigorous",
      council_mode: "host_plus_one",
      council_pool: dedupeSlots(councilOrdered.slice(0, 4).map(slotRefFromRosterMember)),
      execute_slots: dedupeSlots(modeWriters.slice(0, 3).map(slotRefFromRosterMember)),
      review_slots: dedupeSlots(modeReviewers.slice(0, 2).map(slotRefFromRosterMember)),
    };
  };

  return {
    version: 1,
    revision: 0,
    enabled: false,
    active_mode: "balanced",
    modes: {
      economy: makeMode("economy"),
      balanced: makeMode("balanced"),
      rigorous: makeMode("rigorous"),
    },
    updated_at: 0,
  };
}

export function cloneTeamFlowProfile(profile: TeamFlowProfile): TeamFlowProfile {
  return {
    version: 1,
    revision: profile.revision,
    enabled: profile.enabled,
    active_mode: profile.active_mode,
    updated_at: profile.updated_at,
    modes: {
      economy: {
        council_enabled: profile.modes.economy.council_enabled,
        council_mode: profile.modes.economy.council_mode,
        council_pool: profile.modes.economy.council_pool.map((s) => ({ ...s })),
        execute_slots: profile.modes.economy.execute_slots.map((s) => ({ ...s })),
        review_slots: profile.modes.economy.review_slots.map((s) => ({ ...s })),
      },
      balanced: {
        council_enabled: profile.modes.balanced.council_enabled,
        council_mode: profile.modes.balanced.council_mode,
        council_pool: profile.modes.balanced.council_pool.map((s) => ({ ...s })),
        execute_slots: profile.modes.balanced.execute_slots.map((s) => ({ ...s })),
        review_slots: profile.modes.balanced.review_slots.map((s) => ({ ...s })),
      },
      rigorous: {
        council_enabled: profile.modes.rigorous.council_enabled,
        council_mode: profile.modes.rigorous.council_mode,
        council_pool: profile.modes.rigorous.council_pool.map((s) => ({ ...s })),
        execute_slots: profile.modes.rigorous.execute_slots.map((s) => ({ ...s })),
        review_slots: profile.modes.rigorous.review_slots.map((s) => ({ ...s })),
      },
    },
  };
}

function sanitizeSlots(raw: unknown, fallback: readonly TeamFlowSlotRef[]): TeamFlowSlotRef[] {
  if (!Array.isArray(raw)) return fallback.map((s) => ({ ...s }));
  const parsed: TeamFlowSlotRef[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const rawBackend = typeof rec.backend === "string" ? rec.backend.trim() : "";
    if (!isRealBackendId(rawBackend)) continue;
    parsed.push({
      ...(typeof rec.staff_id === "string" && rec.staff_id.trim() ? { staff_id: rec.staff_id.trim() } : {}),
      backend: rawBackend,
      company_id: typeof rec.company_id === "string" ? normOpt(rec.company_id) : null,
      model: typeof rec.model === "string" ? normOpt(rec.model) : null,
      effort: typeof rec.effort === "string" ? normOpt(rec.effort) : null,
    });
  }
  return dedupeSlots(parsed);
}

export interface TeamFlowModePatch {
  council_enabled?: boolean;
  council_mode?: CouncilMode;
  council_pool?: TeamFlowSlotRef[];
  execute_slots?: TeamFlowSlotRef[];
  review_slots?: TeamFlowSlotRef[];
}

export interface TeamFlowSaveInput {
  version?: 1;
  enabled?: boolean;
  active_mode?: TeamFlowMode;
  modes?: Partial<Record<TeamFlowMode, TeamFlowModePatch>>;
}

export interface StoredTeamFlowProfile {
  version: 1;
  revision: number;
  enabled?: boolean;
  active_mode?: TeamFlowMode;
  modes: Partial<Record<TeamFlowMode, TeamFlowModePatch>>;
  updated_at: number;
}

export function sanitizeStoredTeamFlowProfile(raw: unknown): StoredTeamFlowProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawModes = (obj.modes && typeof obj.modes === "object" ? obj.modes : {}) as Record<string, unknown>;
  const modes: Partial<Record<TeamFlowMode, TeamFlowModePatch>> = {};
  for (const mode of FLOW_MODES) {
    const rawCfg = rawModes[mode];
    if (!rawCfg || typeof rawCfg !== "object") continue;
    const cfg = rawCfg as Record<string, unknown>;
    const patch: TeamFlowModePatch = {};
    if (typeof cfg.council_enabled === "boolean") patch.council_enabled = cfg.council_enabled;
    if (cfg.council_mode === "dual_external" || cfg.council_mode === "host_plus_one") {
      patch.council_mode = cfg.council_mode;
    }
    if (Array.isArray(cfg.council_pool)) patch.council_pool = sanitizeSlots(cfg.council_pool, []);
    if (Array.isArray(cfg.execute_slots)) patch.execute_slots = sanitizeSlots(cfg.execute_slots, []);
    if (Array.isArray(cfg.review_slots)) patch.review_slots = sanitizeSlots(cfg.review_slots, []);
    if (Object.keys(patch).length > 0) {
      modes[mode] = patch;
    }
  }
  return {
    version: 1,
    revision:
      typeof obj.revision === "number" && Number.isFinite(obj.revision) && obj.revision >= 0
        ? Math.trunc(obj.revision)
        : 0,
    ...(typeof obj.enabled === "boolean" ? { enabled: obj.enabled } : {}),
    ...(obj.active_mode === "economy" || obj.active_mode === "balanced" || obj.active_mode === "rigorous"
      ? { active_mode: obj.active_mode }
      : {}),
    modes,
    updated_at: typeof obj.updated_at === "number" && Number.isFinite(obj.updated_at) ? obj.updated_at : 0,
  };
}

export function mergeTeamFlowOverride(
  existingRaw: unknown,
  patch: TeamFlowSaveInput,
  revision: number,
  updatedAt: number,
): StoredTeamFlowProfile {
  const prev = sanitizeStoredTeamFlowProfile(existingRaw);
  const modes: Partial<Record<TeamFlowMode, TeamFlowModePatch>> = {};
  for (const mode of FLOW_MODES) {
    const prevMode = prev?.modes[mode];
    const patchMode = patch.modes?.[mode];
    const nextMode: TeamFlowModePatch = {
      ...(prevMode ? {
        ...(prevMode.council_enabled !== undefined ? { council_enabled: prevMode.council_enabled } : {}),
        ...(prevMode.council_mode !== undefined ? { council_mode: prevMode.council_mode } : {}),
        ...(prevMode.council_pool !== undefined ? { council_pool: prevMode.council_pool.map((s) => ({ ...s })) } : {}),
        ...(prevMode.execute_slots !== undefined ? { execute_slots: prevMode.execute_slots.map((s) => ({ ...s })) } : {}),
        ...(prevMode.review_slots !== undefined ? { review_slots: prevMode.review_slots.map((s) => ({ ...s })) } : {}),
      } : {}),
    };
    if (patchMode && typeof patchMode === "object") {
      if (typeof patchMode.council_enabled === "boolean") nextMode.council_enabled = patchMode.council_enabled;
      if (patchMode.council_mode === "dual_external" || patchMode.council_mode === "host_plus_one") {
        nextMode.council_mode = patchMode.council_mode;
      }
      if (Array.isArray(patchMode.council_pool)) nextMode.council_pool = sanitizeSlots(patchMode.council_pool, []);
      if (Array.isArray(patchMode.execute_slots)) nextMode.execute_slots = sanitizeSlots(patchMode.execute_slots, []);
      if (Array.isArray(patchMode.review_slots)) nextMode.review_slots = sanitizeSlots(patchMode.review_slots, []);
    }
    if (Object.keys(nextMode).length > 0) {
      modes[mode] = nextMode;
    }
  }
  const activeMode: TeamFlowMode =
    patch.active_mode === "economy" || patch.active_mode === "balanced" || patch.active_mode === "rigorous"
      ? patch.active_mode
      : prev?.active_mode ?? "balanced";
  return {
    version: 1,
    revision,
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : (prev?.enabled ?? false),
    active_mode: activeMode,
    modes,
    updated_at: updatedAt,
  };
}

export function diffTeamFlowPatch(base: TeamFlowProfile, draft: TeamFlowProfile): TeamFlowSaveInput {
  const patch: TeamFlowSaveInput = {};
  if (draft.enabled !== base.enabled) patch.enabled = draft.enabled;
  if (draft.active_mode !== base.active_mode) patch.active_mode = draft.active_mode;
  const modesPatch: Partial<Record<TeamFlowMode, TeamFlowModePatch>> = {};
  for (const mode of FLOW_MODES) {
    const prev = base.modes[mode];
    const next = draft.modes[mode];
    const m: TeamFlowModePatch = {};
    if (next.council_enabled !== prev.council_enabled) m.council_enabled = next.council_enabled;
    if (next.council_mode !== prev.council_mode) m.council_mode = next.council_mode;
    if (JSON.stringify(next.council_pool) !== JSON.stringify(prev.council_pool)) m.council_pool = next.council_pool;
    if (JSON.stringify(next.execute_slots) !== JSON.stringify(prev.execute_slots)) m.execute_slots = next.execute_slots;
    if (JSON.stringify(next.review_slots) !== JSON.stringify(prev.review_slots)) m.review_slots = next.review_slots;
    if (Object.keys(m).length > 0) modesPatch[mode] = m;
  }
  if (Object.keys(modesPatch).length > 0) patch.modes = modesPatch;
  return patch;
}

export function normalizeTeamFlowProfile(
  raw: unknown,
  fallbackRoster: readonly StaffRosterMember[] = [],
  identities?: Record<string, { enabled?: boolean; base_role?: WorkerRole } | undefined> | null,
): TeamFlowProfile {
  const base = buildDefaultTeamFlowProfile(fallbackRoster, identities);
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Record<string, unknown>;
  const activeMode: TeamFlowMode =
    obj.active_mode === "economy" || obj.active_mode === "balanced" || obj.active_mode === "rigorous"
      ? obj.active_mode
      : base.active_mode;
  const rawModes = (obj.modes && typeof obj.modes === "object" ? obj.modes : {}) as Record<string, unknown>;
  const modes = { ...base.modes };
  for (const mode of FLOW_MODES) {
    const rawCfg = rawModes[mode];
    const fb = base.modes[mode];
    if (!rawCfg || typeof rawCfg !== "object") continue;
    const cfg = rawCfg as Record<string, unknown>;
    const councilMode: CouncilMode =
      cfg.council_mode === "dual_external" || cfg.council_mode === "host_plus_one"
        ? cfg.council_mode
        : fb.council_mode;
    modes[mode] = {
      council_enabled: typeof cfg.council_enabled === "boolean" ? cfg.council_enabled : fb.council_enabled,
      council_mode: councilMode,
      council_pool: sanitizeSlots(cfg.council_pool, fb.council_pool),
      execute_slots: sanitizeSlots(cfg.execute_slots, fb.execute_slots),
      review_slots: sanitizeSlots(cfg.review_slots, fb.review_slots),
    };
  }
  return {
    version: 1,
    revision: typeof obj.revision === "number" && Number.isFinite(obj.revision) && obj.revision >= 0
      ? Math.trunc(obj.revision)
      : 0,
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : false,
    active_mode: activeMode,
    modes,
    updated_at: typeof obj.updated_at === "number" && Number.isFinite(obj.updated_at) ? obj.updated_at : 0,
  };
}

export function resolveCouncilParticipants<T extends CouncilSeatCandidate>(
  config: TeamFlowModeConfig,
  profiles: readonly T[],
  hostContext: HostContext,
  options?: {
    isEligible?: (seat: T) => boolean;
  },
): CouncilResolution<T> {
  const hostVendor = hostContext.vendor_family ? hostContext.vendor_family.toLowerCase() : null;
  const hostParticipates = config.council_mode === "host_plus_one" && Boolean(hostVendor);
  const result: CouncilResolution<T> = {
    enabled: config.council_enabled,
    mode: config.council_mode,
    host_participates: hostParticipates,
    host_context: hostContext,
    primary_external: null,
    secondary_external: null,
    skipped: [],
  };
  if (!config.council_enabled) return result;

  const matchedSeats: T[] = [];
  const seenIds = new Set<string>();
  for (const slot of config.council_pool) {
    const match = profiles.find((seat) => !seenIds.has(seat.staff_id) && matchesTeamFlowSlot(seat, slot));
    if (match) {
      seenIds.add(match.staff_id);
      matchedSeats.push(match);
    }
  }

  for (const seat of matchedSeats) {
    const family = seatVendorFamily(seat).toLowerCase();
    if (options?.isEligible && !options.isEligible(seat)) {
      result.skipped.push({
        staff_id: seat.staff_id,
        name: seat.name,
        vendor_family: family,
        reason: "ineligible",
      });
      continue;
    }
    if (hostParticipates && hostVendor && family === hostVendor) {
      result.skipped.push({
        staff_id: seat.staff_id,
        name: seat.name,
        vendor_family: family,
        reason: "same_vendor_as_host",
      });
      continue;
    }
    if (!result.primary_external) {
      result.primary_external = seat;
      if (hostParticipates) break;
      continue;
    }
    if (!hostParticipates) {
      const primaryFamily = seatVendorFamily(result.primary_external).toLowerCase();
      if (family === primaryFamily) {
        result.skipped.push({
          staff_id: seat.staff_id,
          name: seat.name,
          vendor_family: family,
          reason: "duplicate_vendor_family",
        });
        continue;
      }
      if (!result.secondary_external) {
        result.secondary_external = seat;
        break;
      }
    }
  }

  return result;
}

function hostFromHint(hint: string): { host: HostClientKind; vendor_family: string | null } | null {
  const s = hint.trim().toLowerCase();
  if (!s) return null;
  if (s === "antigravity" || s === "agy" || s.includes("antigravity")) {
    return { host: "antigravity", vendor_family: "google" };
  }
  if (s === "gemini-app" || s === "gemini" || s.includes("gemini")) {
    return { host: "gemini-app", vendor_family: "google" };
  }
  if (s === "codex" || s.includes("codex") || s.includes("openai")) {
    return { host: "codex", vendor_family: "openai" };
  }
  if (s === "workbuddy" || s === "codebuddy" || s.includes("workbuddy") || s.includes("codebuddy")) {
    return { host: "workbuddy", vendor_family: "tencent" };
  }
  if (s === "cursor" || s.includes("cursor")) {
    return { host: "cursor", vendor_family: "cursor" };
  }
  if (s === "claude-code" || s === "claude" || s.includes("claude")) {
    return { host: "claude-code", vendor_family: "anthropic" };
  }
  if (s === "http") {
    return { host: "http", vendor_family: null };
  }
  return null;
}

export function detectHostContext(opts?: {
  explicitHost?: string | null;
  clientName?: string | null;
  dataDir?: string | null;
  env?: Record<string, string | undefined>;
  transport?: "mcp" | "http";
}): HostContext {
  const clientName = normOpt(opts?.clientName);
  const explicit = opts?.explicitHost ? hostFromHint(opts.explicitHost) : null;
  if (explicit) return { ...explicit, client_name: clientName };
  if (opts?.explicitHost?.trim().toLowerCase() === "generic") {
    return { host: "unknown", vendor_family: null, client_name: clientName };
  }

  const envHost = opts?.env?.POLY_SWARM_HOST ? hostFromHint(opts.env.POLY_SWARM_HOST) : null;
  if (envHost) return { ...envHost, client_name: clientName };

  const fromClient = clientName ? hostFromHint(clientName) : null;
  if (fromClient) return { ...fromClient, client_name: clientName };

  if (opts?.env?.CODEX_THREAD_ID?.trim()) {
    return { host: "codex", vendor_family: "openai", client_name: clientName };
  }

  const normalizedDir = (opts?.dataDir ?? "").replace(/\\/g, "/").toLowerCase();
  if (normalizedDir.includes(".gemini/antigravity") || normalizedDir.includes("/antigravity")) {
    return { host: "antigravity", vendor_family: "google", client_name: clientName };
  }
  if (/(?:^|\/)gemini-app(?:\/|$)/.test(normalizedDir) || /\/\.poly-swarm\/gemini(?:\/|$)/.test(normalizedDir)) {
    return { host: "gemini-app", vendor_family: "google", client_name: clientName };
  }
  if (normalizedDir.includes("/.codex") || normalizedDir.includes("/codex/")) {
    return { host: "codex", vendor_family: "openai", client_name: clientName };
  }
  if (normalizedDir.includes("workbuddy")) {
    return { host: "workbuddy", vendor_family: "tencent", client_name: clientName };
  }

  return {
    host: opts?.transport === "http" ? "http" : "unknown",
    vendor_family: null,
    client_name: clientName,
  };
}

import type {
  AgyAccountOption,
  AgyCompanyView,
  BackendConfigEntry,
  BackendModelOption,
  BoardMessage,
  CapabilityTag,
  ConversationArchiveSummary,
  ConversationWaveSummary,
  CustomAgentSummary,
  DashboardSnapshot,
  HostContext,
  RealBackendId,
  RegisteredCompanyView,
  ResolvedDispatchIdentity,
  StaffAvatarId,
  StaffRosterMember,
  TeamFlowMode,
  TeamFlowProfile,
  TeamFlowSlotRef,
  TeamSummary,
  UsageBreakdownSummary,
  WorkerRole,
  WorkspaceMode,
} from "../shared/types.js";
import {
  STUDIO_AVATAR_URIS,
  STUDIO_BG_URI,
  STUDIO_DESK_GIFS,
  STUDIO_DESK_STATIC_URIS,
} from "./assets_studio.generated.js";
import {
  backendColor,
  registerStudioAssets,
  renderBackendLogoDataUri,
  renderBrandLogoSvg,
  renderEmployeeAvatarSvg,
  renderVendorBuildingSvg,
} from "./avatars_3d.js";
import agyLogo from "./assets/agent-logos/agy.webp";
import codebuddyLogo from "./assets/agent-logos/codebuddy.webp";
import codexLogo from "./assets/agent-logos/codex.webp";
import cursorLogo from "./assets/agent-logos/cursor.webp";
import grokLogo from "./assets/agent-logos/grok.webp";
import opencodeLogo from "./assets/agent-logos/opencode.webp";
import qoderLogo from "./assets/agent-logos/qoder.webp";
import traeLogo from "./assets/agent-logos/trae.webp";
import { isReadonlyBuiltinIdentity, READONLY_BUILTIN_IDENTITY_IDS } from "../shared/role_skills.js";

registerStudioAssets({
  bgUri: STUDIO_BG_URI,
  avatars: STUDIO_AVATAR_URIS,
  deskGifs: STUDIO_DESK_GIFS,
  deskStaticUris: STUDIO_DESK_STATIC_URIS,
});
import {
  buildDefaultTeamFlowProfile,
  detectHostContext,
  isFormalReviewerRole,
  isStrictReadonlyBackendFromHealth,
  matchesTeamFlowSlot,
  resolveCouncilParticipants,
  resolveStaffEffectiveRole,
  rosterMemberToCouncilCandidate,
} from "../shared/team_flow.js";
import { inferVendorFamily } from "../shared/vendor_family.js";
import { renderNativeOverview } from "./native_view.js";
import { getLanguage, getPreferences, t } from "./i18n.js";
import { esc } from "./markdown.js";
import {
  blackboardTagTone,
  filterAndSortConversationArchives,
  formatRelativeTime,
  formatShortRepoLabels,
  getLatestBlackboardSignal,
  pickDefaultReviewWave,
  policyLayerBadgeClass,
  policyLayerShortLabel,
  graphEdgeKindLabel,
  type ArchiveSortKey,
  type BackendDraftState,
} from "./swarm_view_model.js";

const REAL_BACKENDS: RealBackendId[] = ["agy", "codex", "claude-code", "cursor", "grok", "opencode", "codebuddy", "qoder", "trae"];

const label = (key: string) => esc(t(key));
const words = (zh: string, en: string) => esc(getLanguage() === "en" ? en : zh);
const compact = (n: number) => Intl.NumberFormat(getLanguage(), { notation: "compact", maximumFractionDigits: 1 }).format(n);
const usd = (n: number | undefined) => n === undefined ? "—" : "$" + n.toFixed(n > 0 && n < 0.01 ? 4 : 2);
const brand = (id: string) => backendColor(id);

function renderRoleSkillField(args: { id: string; value?: string[] | null; layered?: boolean; disabled: boolean }): string {
  return `<div class="cfg-field">
    <label class="cfg-field-label" for="${esc(args.id)}">${words("岗位 Skill", "Role Skills")}</label>
    <textarea id="${esc(args.id)}" class="input-sm" rows="2" aria-describedby="${esc(args.id)}-hint" placeholder=".agents/skills/code-review/SKILL.md" ${args.disabled ? "disabled" : ""}>${esc((args.value ?? []).join("\n"))}</textarea>
    <small id="${esc(args.id)}-hint" class="muted">${words("每行一个工作区相对路径。派发时提示员工按需读取，不安装 Skill，也不增加工具权限。", "Enter one workspace-relative path per line. Workers are prompted to read relevant skills; this installs nothing and grants no access.")}${args.layered ? ` ${words("留空继承；填写后替换下层列表。", "Leave blank to inherit, or enter paths to replace the lower layer.")}` : ""}</small>
  </div>`;
}

const BACKEND_DISPLAY_META: Partial<Record<RealBackendId, { title: string; roleHint: string }>> = {
  agy: { title: "Antigravity (agy)", roleHint: "架构设计 / 规划 / 多模态审查" },
  codex: { title: "Codex CLI (codex)", roleHint: "核心工程实现 / 测试验证" },
  "claude-code": { title: "Claude Code (claude-code)", roleHint: "复杂工程实现 / 深度推理" },
  cursor: { title: "Cursor Agent (cursor)", roleHint: "交互界面 / 多文件协作编辑" },
  grok: { title: "Grok CLI (grok)", roleHint: "深度研究 / 精确计费统计" },
  opencode: { title: "OpenCode (opencode)", roleHint: "高并发扇出 / 免费与多源模型" },
  codebuddy: { title: "CodeBuddy (codebuddy)", roleHint: "企业研发 / 混元与主流模型" },
  qoder: { title: "Qoder CLI (qoder)", roleHint: "多模型协同 / 快速执行" },
  trae: { title: "TRAE CLI (trae)", roleHint: "智能模型路由 / 工程构建" },
};

const EFFORT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "", label: "CLI 默认" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

const CAMPUS_ANCHORS: Partial<Record<RealBackendId, { x: number; y: number }>> = {
  codex: { x: 290, y: 112 },
  "claude-code": { x: 500, y: 86 },
  trae: { x: 710, y: 112 },
  agy: { x: 158, y: 222 },
  cursor: { x: 842, y: 222 },
  opencode: { x: 158, y: 398 },
  grok: { x: 842, y: 398 },
  codebuddy: { x: 350, y: 494 },
  qoder: { x: 650, y: 494 },
};

const CAMPUS_AGENT_LOGOS: Partial<Record<RealBackendId, string>> = {
  agy: agyLogo, codebuddy: codebuddyLogo, codex: codexLogo, cursor: cursorLogo,
  grok: grokLogo, opencode: opencodeLogo, qoder: qoderLogo, trae: traeLogo,
  "claude-code": renderBackendLogoDataUri("claude-code"),
};

function renderCampusBuilding(id: RealBackendId | string, size: number): string {
  const logo = CAMPUS_AGENT_LOGOS[id as RealBackendId] ?? renderBackendLogoDataUri(id);
  return `<span class="campus-branded-building" aria-hidden="true">${renderVendorBuildingSvg(id, size)}${logo ? `<span class="campus-agent-sign"><img src="${esc(logo)}" alt="" draggable="false" /></span>` : ""}</span>`;
}

/** All built-in vendors plus any dynamically enabled `custom:*` backend from the snapshot. */
function campusBackendIds(snap: DashboardSnapshot): string[] {
  const custom = (snap.custom_agents ?? [])
    .filter((agent) => agent.enabled && typeof agent.id === "string" && agent.id.startsWith("custom:"))
    .map((agent) => agent.id);
  return [...REAL_BACKENDS, ...new Set(custom)];
}

function backendTitle(id: string): string {
  return (BACKEND_DISPLAY_META[id as RealBackendId] ?? { title: id, roleHint: "" }).title.split(" (")[0] ?? id;
}

export interface CompanyEditorDraft {
  mode: "create" | "edit";
  id: string;
  backend: string;
  name: string;
  profile_dir: string;
  env_file: string;
  default_model: string;
  default_effort: string;
  enabled: boolean;
  /** Redacted info from the stored company, used only to hint what an empty input will preserve. */
  existingProfileHint?: string | null;
  existingHasProfileDir?: boolean;
  existingHasEnvFile?: boolean;
  clearProfileDir?: boolean;
  clearEnvFile?: boolean;
}

export interface CustomAgentEditorDraft {
  mode: "create" | "edit";
  id: string;
  label: string;
  command: string;
  args: string;
  env: string;
  default_model: string;
  default_effort: string;
  supports_strict_readonly: boolean;
  enabled: boolean;
  /** Redacted summary of the stored agent; edit mode never prefills command/args/env. */
  existingCommandBasename?: string;
  existingArgsCount?: number;
  existingEnvKeys?: string[];
  clearArgs?: boolean;
  clearEnv?: boolean;
}

/** Build the canonical `custom:<slug>` id from a user supplied slug. */
export function customAgentIdFromSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "");
  return `custom:${normalized || "agent"}`;
}

export function parseAgentArgs(raw: string): string[] {
  return raw.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);
}

export function parseAgentEnv(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = trimmed.slice(idx + 1).trim();
  }
  return env;
}

/**
 * Build an incremental company update config. Empty path inputs that the user did not explicitly
 * clear are omitted so the server keeps the stored value instead of wiping it with null.
 */
export function buildCompanyUpdateConfig(draft: CompanyEditorDraft): Record<string, unknown> {
  const config: Record<string, unknown> = {
    name: draft.name,
    enabled: draft.enabled,
    default_model: draft.default_model || null,
    default_effort: draft.default_effort || null,
  };
  if (draft.profile_dir) config.profile_dir = draft.profile_dir;
  else if (draft.clearProfileDir) config.profile_dir = null;
  if (draft.env_file) config.env_file = draft.env_file;
  else if (draft.clearEnvFile) config.env_file = null;
  return config;
}

/**
 * Build an incremental custom-agent patch. command/args/env are only included when the user
 * supplied a valid replacement or explicitly asked to clear them; stored values are preserved
 * otherwise. Unparsable input throws so the caller can surface an error instead of wiping config.
 */
export function buildCustomAgentPatch(draft: CustomAgentEditorDraft): Record<string, unknown> {
  const patch: Record<string, unknown> = {
    id: draft.id,
    label: draft.label,
    default_model: draft.default_model || null,
    default_effort: draft.default_effort || null,
    supports_strict_readonly: draft.supports_strict_readonly,
    enabled: draft.enabled,
  };
  if (draft.command) patch.command = draft.command;

  const rawArgs = draft.args.trim();
  if (rawArgs) {
    const parsed = parseAgentArgs(rawArgs);
    if (!parsed.length) {
      throw new Error(getLanguage() === "en"
        ? "Arguments could not be parsed. Separate valid arguments with spaces, commas or newlines."
        : "启动参数无法解析，请用空格、逗号或换行分隔有效参数。");
    }
    patch.args = parsed;
  } else if (draft.clearArgs) {
    // Only an explicit clear may replace stored arguments with an empty list.
    patch.args = [];
  }

  const rawEnv = draft.env.trim();
  if (rawEnv) {
    const env = parseAgentEnvStrict(rawEnv);
    if (Object.keys(env).length) patch.env = env;
  } else if (draft.clearEnv) {
    // Only an explicit clear may replace stored env with an empty object.
    patch.env = {};
  }
  return patch;
}

/** Parse env text for edits, rejecting malformed non-comment lines instead of silently dropping them. */
function parseAgentEnvStrict(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    const key = idx > 0 ? trimmed.slice(0, idx).trim() : "";
    if (idx <= 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(getLanguage() === "en"
        ? `Invalid environment line "${trimmed}". Use KEY=VALUE with a valid variable name.`
        : `环境变量行「${trimmed}」格式不正确，请使用 KEY=VALUE 且键名为合法变量名。`);
    }
    env[key] = trimmed.slice(idx + 1).trim();
  }
  return env;
}

function companyStatusMeta(status: RegisteredCompanyView["status"]): { text: string; cls: string } {
  if (status === "cooling") return { text: label("cooling"), cls: "badge-warn" };
  if (status === "disabled") return { text: label("disabled"), cls: "" };
  if (status === "missing_env") return { text: label("missingEnv"), cls: "badge-warn" };
  return { text: label("companyReady"), cls: "badge-ok" };
}

function customBackendIds(snap: DashboardSnapshot): string[] {
  const ids = new Set<string>();
  for (const agent of snap.custom_agents ?? []) {
    if (agent?.enabled && typeof agent.id === "string" && agent.id.startsWith("custom:")) ids.add(agent.id);
  }
  for (const company of snap.companies ?? []) {
    if (typeof company?.backend === "string" && company.backend.startsWith("custom:")) ids.add(company.backend);
  }
  return [...ids].sort();
}

/** Multi-backend registered-company registry, including Antigravity account projections. */
export function renderCompanyRegistry(
  snap: DashboardSnapshot,
  filterBackend = "all",
  selectedAgyCompanyId: string | null = null,
): string {
  const all = snap.companies ?? [];
  const ids = [...REAL_BACKENDS, ...customBackendIds(snap)].filter((id, idx, arr) => arr.indexOf(id) === idx);
  const visible = filterBackend === "all" ? all : all.filter((entry) => entry.backend === filterBackend);
  const usageRows = snap.company_usage ?? [];
  const healthMap = new Map(snap.backends.map((item) => [item.backend, item]));
  const agyCompaniesById = new Map((snap.agy_companies ?? []).map((entry) => [entry.id, entry]));
  const now = Date.now();
  const filters = ["all", ...ids]
    .map((id) => {
      const active = filterBackend === id;
      const count = id === "all" ? all.length : all.filter((entry) => entry.backend === id).length;
      return `<button type="button" class="filter-pill" data-action="filter-company-backend" data-backend="${esc(id)}" aria-pressed="${active}">${esc(id === "all" ? words("全部", "All") : backendTitle(id))} <span class="muted">${esc(count)}</span></button>`;
    })
    .join("");
  const cards = visible
    .map((entry) => {
      const usage = usageRows.find((row) => (row.company_id ?? row.key) === entry.id);
      const agyMatch = entry.backend === "agy" ? agyCompaniesById.get(entry.id) : undefined;
      const dispatchDisabled = entry.enabled && agyMatch?.enabled === false;
      const status = dispatchDisabled
        ? { cls: "badge-warn", text: words("派发停用", "Dispatch disabled") }
        : companyStatusMeta(entry.status);
      const isSelected = Boolean(agyMatch && selectedAgyCompanyId === entry.id);
      const cooling = (entry.cooldown_until ?? 0) > now;
      const readonlyOk = isStrictReadonlyBackendFromHealth(entry.backend, healthMap.get(entry.backend), snap.custom_agents);
      const modelHint = (entry.default_model ?? "").toLowerCase();
      const freeTier =
        modelHint.includes("flash") ||
        modelHint.includes("free") ||
        entry.backend === "codebuddy" ||
        entry.backend === "qoder";
      return `<article class="company-registry-card${isSelected ? " is-selected" : ""}" data-company-id="${esc(entry.id)}" style="--company:${brand(entry.backend)}">
        <div class="company-registry-head">
          ${renderCampusBuilding(entry.backend, 44)}
          <div class="company-registry-title"><strong>${esc(entry.name)}</strong><small class="mono">${esc(entry.id)}</small></div>
          <span class="badge ${status.cls}">${status.text}</span>
        </div>
        <div class="pill-row">
          <span class="badge company-backend-chip">${esc(backendTitle(entry.backend))}</span>
          <span class="badge ${readonlyOk ? "badge-ok" : ""}" title="${words("是否支持严格只读独立审校", "Strict read-only review qualification")}">${readonlyOk ? words("只读资质 ✓", "Readonly ✓") : words("仅写/辅助", "Write/Aux")}</span>
          ${freeTier ? `<span class="badge badge-free">${words("免费/经济", "Free/Economy")}</span>` : ""}
          ${agyMatch?.account_hint ? `<span class="badge mono">${esc(agyMatch.account_hint)}</span>` : ""}
          ${entry.has_profile_dir ? `<span class="badge" title="${words("仅显示目录末级名称", "Only the directory name is shown")}">${label("profileHint")}: ${esc(entry.profile_hint ?? "")}</span>` : ""}
          ${agyMatch
            ? `<span class="badge ${agyMatch.account_available ? "badge-ok" : "badge-warn"}">${agyMatch.account_available ? words("凭据已保存", "Account saved") : words("凭据不可用", "Account unavailable")}</span>`
            : entry.has_env_file
              ? `<span class="badge badge-ok">env_file</span>`
              : `<span class="badge badge-warn">${words("无环境文件", "No env file")}</span>`}
          ${entry.default_model ? `<span class="badge mono">${esc(entry.default_model)}</span>` : ""}
          ${entry.default_effort ? `<span class="badge">${esc(entry.default_effort)}</span>` : ""}
          ${cooling ? `<span class="badge badge-warn">${label("cooling")}</span>` : ""}
        </div>
        <div class="company-registry-metrics">
          <span>${label("turns")} <strong>${esc(usage?.turns ?? 0)}</strong></span>
          <span>tokens <strong>${esc(compact(usage?.total_tokens ?? 0))}</strong></span>
          <span>${esc(usage?.priced_turns ? usd(usage.known_cost_usd) : "—")}</span>
        </div>
        <div class="company-registry-actions">
          ${agyMatch ? `<button type="button" class="btn btn-sm-pad${isSelected ? " btn-primary" : ""}" data-action="select-agy-company" data-company="${esc(entry.id)}" aria-pressed="${isSelected}">${words("详情", "Details")}</button>` : ""}
          <button type="button" class="btn btn-sm-pad" data-action="edit-company" data-company="${esc(entry.id)}">${label("editProfile")}</button>
          <button type="button" class="btn btn-sm-pad" data-action="toggle-company-enabled" data-company="${esc(entry.id)}" aria-pressed="${entry.enabled}">${entry.enabled ? label("disabled") : words("启用", "Enable")}</button>
          ${cooling ? `<button type="button" class="btn btn-sm-pad" data-action="clear-company-cooldown" data-company="${esc(entry.id)}">${label("clearCooldown")}</button>` : ""}
          <button type="button" class="btn btn-sm-pad btn-danger" data-action="delete-company" data-company="${esc(entry.id)}">${label("deleteLabel")}</button>
        </div>
      </article>`;
    })
    .join("");
  return `<section class="panel-card company-registry" aria-label="${label("companyRegistry")}">
    <div class="section-head">
      <h3 class="section-title">${label("companyRegistry")}</h3>
      <div class="pill-row">
        <button type="button" class="btn btn-sm-pad" data-action="open-agy-company-import">+ ${words("添加账号公司", "Add account companies")}</button>
        <button type="button" class="btn btn-sm-pad btn-primary" data-action="open-company-editor">+ ${label("registerCompany")}</button>
      </div>
    </div>
    <div class="filter-pills company-filter-pills">${filters}</div>
    ${visible.length ? `<div class="company-registry-grid">${cards}</div>`
      : `<p class="muted">${words("尚无该公司后端下的注册公司。", "No registered company for this backend yet.")}</p>`}
  </section>`;
}

export function renderCompanyEditorModal(snap: DashboardSnapshot, draft: CompanyEditorDraft | null): string {
  if (!draft) return "";
  const options = [...REAL_BACKENDS, ...customBackendIds(snap)].filter((id, idx, arr) => arr.indexOf(id) === idx);
  const isCreate = draft.mode === "create";
  const profilePlaceholder = isCreate
    ? words("可选，绝对路径", "Optional, absolute path")
    : draft.existingHasProfileDir
      ? `${words("留空保持不变", "Leave blank to keep")}${draft.existingProfileHint ? ` · ${draft.existingProfileHint}` : ""}`
      : words("可选，绝对路径", "Optional, absolute path");
  const envPlaceholder = isCreate
    ? words("可选，绝对路径", "Optional, absolute path")
    : draft.existingHasEnvFile ? label("existingEnvHint") : words("可选，绝对路径", "Optional, absolute path");
  return `<div class="drawer-scrim staff-modal-scrim" data-action="close-company-editor">
    <section class="panel-card staff-editor-modal company-editor-modal" role="dialog" aria-modal="true"
      aria-label="${isCreate ? label("registerCompany") : words("编辑公司", "Edit company")}">
      <header class="section-head"><h3>${isCreate ? label("registerCompany") : `${words("编辑公司", "Edit company")} · ${esc(draft.name)}`}</h3>
        <button type="button" class="btn btn-icon" data-action="close-company-editor" aria-label="${label("cancel")}">×</button></header>
      <div class="staff-editor-form">
        <div class="cfg-row-2">
          <label class="cfg-field"><span class="cfg-field-label">${words("公司名称", "Company name")}</span>
            <input id="company-editor-name" class="input-sm" maxlength="48" data-company-field="name" value="${esc(draft.name)}" /></label>
          <label class="cfg-field"><span class="cfg-field-label">${label("staffVendor")}</span>
            <select id="company-editor-backend" class="select-sm" data-company-field="backend">
              ${options.map((id) => `<option value="${esc(id)}" ${draft.backend === id ? "selected" : ""}>${esc(backendTitle(id))}</option>`).join("")}
            </select></label>
        </div>
        <div class="cfg-row-2">
          <label class="cfg-field"><span class="cfg-field-label">${words("隔离配置目录", "Profile directory")}</span>
            <input id="company-editor-profile" class="input-sm" data-company-field="profile_dir" value="${esc(draft.profile_dir)}" placeholder="${esc(profilePlaceholder)}" /></label>
          <label class="cfg-field"><span class="cfg-field-label">${words("环境文件", "Environment file")}</span>
            <input id="company-editor-env-file" class="input-sm" data-company-field="env_file" value="${esc(draft.env_file)}" placeholder="${esc(envPlaceholder)}" /></label>
        </div>
        ${isCreate ? "" : `<div class="cfg-row-2">
          <label class="preference-row"><span>${label("clearProfileDir")}</span>
            <span class="switch"><input type="checkbox" role="switch" data-company-field="clearProfileDir" ${draft.clearProfileDir ? "checked" : ""}><span class="switch-track"></span></span></label>
          <label class="preference-row"><span>${label("clearEnvFile")}</span>
            <span class="switch"><input type="checkbox" role="switch" data-company-field="clearEnvFile" ${draft.clearEnvFile ? "checked" : ""}><span class="switch-track"></span></span></label>
        </div>`}
        <div class="cfg-row-2">
          <label class="cfg-field"><span class="cfg-field-label">${words("默认模型", "Default model")}</span>
            <input id="company-editor-model" class="input-sm" data-company-field="default_model" value="${esc(draft.default_model)}" /></label>
          <label class="cfg-field"><span class="cfg-field-label">${words("默认推理强度", "Default effort")}</span>
            <select id="company-editor-effort" class="select-sm" data-company-field="default_effort">
              ${EFFORT_OPTIONS.map((opt) => `<option value="${esc(opt.value)}" ${draft.default_effort === opt.value ? "selected" : ""}>${esc(opt.label)}</option>`).join("")}
            </select></label>
        </div>
        <label class="preference-row"><span>${words("启用该公司", "Company enabled")}</span>
          <span class="switch"><input type="checkbox" role="switch" data-company-field="enabled" ${draft.enabled ? "checked" : ""}><span class="switch-track"></span></span></label>
        <p class="muted">${label("companyLocalOnly")}</p>
      </div>
      <footer class="staff-editor-foot">
        <button type="button" class="btn btn-sm-pad" data-action="close-company-editor">${label("cancel")}</button>
        <button type="button" class="btn btn-sm-pad btn-primary" data-action="save-company">${label("saveCompany")}</button>
      </footer>
    </section>
  </div>`;
}

export function renderCustomAgentPanel(snap: DashboardSnapshot): string {
  const agents = snap.custom_agents ?? [];
  const cards = agents
    .map((agent) => {
      const keys = (agent.env_keys ?? []).map((key) => `<span class="badge mono">${esc(key)}</span>`).join("");
      return `<article class="custom-agent-card" data-agent-id="${esc(agent.id)}" style="--company:${brand(agent.id)}">
        <div class="custom-agent-head">
          ${renderCampusBuilding(agent.id, 44)}
          <div class="company-registry-title"><strong>${esc(agent.label)}</strong><small class="mono">${esc(agent.id)}</small></div>
          <span class="badge ${agent.enabled ? "badge-ok" : ""}">${agent.enabled ? words("启用", "Enabled") : label("disabled")}</span>
        </div>
        <div class="pill-row">
          <span class="badge mono">${label("agentCommand")}: ${esc(agent.command_basename)}</span>
          <span class="badge">${esc(agent.args_count)} ${words("个参数", "args")}</span>
          ${agent.default_model ? `<span class="badge mono">${esc(agent.default_model)}</span>` : ""}
          ${agent.supports_strict_readonly ? `<span class="badge badge-ok">${label("readonlyQualified")}</span>` : `<span class="badge badge-warn">${label("noReadonlyLock")}</span>`}
          ${keys ? `<span class="custom-agent-env-keys">${keys}</span>` : ""}
        </div>
        <div class="company-registry-actions">
          <button type="button" class="btn btn-sm-pad" data-action="edit-custom-agent" data-agent="${esc(agent.id)}">${label("editProfile")}</button>
          <button type="button" class="btn btn-sm-pad btn-danger" data-action="delete-custom-agent" data-agent="${esc(agent.id)}">${label("deleteLabel")}</button>
        </div>
      </article>`;
    })
    .join("");
  return `<section class="panel-card custom-agent-panel" aria-label="${label("customAgents")}">
    <div class="section-head">
      <h3 class="section-title">${label("customAgents")} <span class="muted">custom:*</span></h3>
      <button type="button" class="btn btn-sm-pad btn-primary" data-action="open-custom-agent-editor">+ ${words("新增 Agent", "Add agent")}</button>
    </div>
    <p class="muted">${label("agentLocalOnly")}</p>
    ${agents.length ? `<div class="custom-agent-grid">${cards}</div>`
      : `<p class="muted">${words("尚未注册自定义 ACP Agent。", "No custom ACP agent registered yet.")}</p>`}
  </section>`;
}

export function renderCustomAgentEditorModal(draft: CustomAgentEditorDraft | null): string {
  if (!draft) return "";
  const isCreate = draft.mode === "create";
  const commandPlaceholder = isCreate
    ? "acme-agent"
    : draft.existingCommandBasename
      ? `${words("留空保持不变", "Leave blank to keep")} · ${draft.existingCommandBasename}`
      : words("留空保持不变", "Leave blank to keep");
  const argsPlaceholder = isCreate
    ? ""
    : draft.existingArgsCount
      ? `${label("existingArgsHint")} (${draft.existingArgsCount})`
      : words("留空保持不变", "Leave blank to keep");
  const envPlaceholder = isCreate
    ? "API_KEY=..."
    : draft.existingEnvKeys?.length
      ? `${label("existingEnvKeysHint")} · ${draft.existingEnvKeys.join(", ")}`
      : words("留空保持不变", "Leave blank to keep");
  return `<div class="drawer-scrim staff-modal-scrim" data-action="close-custom-agent-editor">
    <section class="panel-card staff-editor-modal custom-agent-editor-modal" role="dialog" aria-modal="true"
      aria-label="${isCreate ? words("新增自定义 Agent", "Add custom agent") : words("编辑自定义 Agent", "Edit custom agent")}">
      <header class="section-head"><h3>${isCreate ? words("新增自定义 Agent", "Add custom agent") : `${words("编辑自定义 Agent", "Edit custom agent")} · ${esc(draft.id)}`}</h3>
        <button type="button" class="btn btn-icon" data-action="close-custom-agent-editor" aria-label="${label("cancel")}">×</button></header>
      <div class="staff-editor-form">
        <div class="cfg-row-2">
          <label class="cfg-field"><span class="cfg-field-label">${words("Slug（生成 custom:&lt;slug&gt;）", "Slug (becomes custom:<slug>)")}</span>
            <input id="custom-agent-slug" class="input-sm mono" maxlength="24" data-agent-field="slug" value="${esc(isCreate ? draft.id.replace(/^custom:/, "") : draft.id.slice(7))}" ${isCreate ? "" : "disabled"} /></label>
          <label class="cfg-field"><span class="cfg-field-label">${words("显示名称", "Display name")}</span>
            <input id="custom-agent-label" class="input-sm" maxlength="48" data-agent-field="label" value="${esc(draft.label)}" /></label>
        </div>
        <label class="cfg-field"><span class="cfg-field-label">${words("可执行命令", "Command")}</span>
          <input id="custom-agent-command" class="input-sm mono" data-agent-field="command" value="${esc(draft.command)}" placeholder="${esc(commandPlaceholder)}" /></label>
        <label class="cfg-field"><span class="cfg-field-label">${words("启动参数（空格/逗号/换行分隔）", "Arguments (space, comma or newline separated)")}</span>
          <textarea id="custom-agent-args" class="input-sm" rows="2" data-agent-field="args" placeholder="${esc(argsPlaceholder)}">${esc(draft.args)}</textarea></label>
        <label class="cfg-field"><span class="cfg-field-label">${words("环境变量（每行 KEY=VALUE，值不会在面板展示）", "Environment (KEY=VALUE per line; values are never displayed)")}</span>
          <textarea id="custom-agent-env" class="input-sm mono" rows="3" data-agent-field="env" placeholder="${esc(envPlaceholder)}">${esc(draft.env)}</textarea></label>
        ${isCreate ? "" : `<div class="cfg-row-2">
          <label class="preference-row"><span>${label("clearArgs")}</span>
            <span class="switch"><input type="checkbox" role="switch" data-agent-field="clearArgs" ${draft.clearArgs ? "checked" : ""}><span class="switch-track"></span></span></label>
          <label class="preference-row"><span>${label("clearEnv")}</span>
            <span class="switch"><input type="checkbox" role="switch" data-agent-field="clearEnv" ${draft.clearEnv ? "checked" : ""}><span class="switch-track"></span></span></label>
        </div>`}
        <div class="cfg-row-2">
          <label class="cfg-field"><span class="cfg-field-label">${words("默认模型", "Default model")}</span>
            <input id="custom-agent-model" class="input-sm" data-agent-field="default_model" value="${esc(draft.default_model)}" /></label>
          <label class="cfg-field"><span class="cfg-field-label">${words("默认推理强度", "Default effort")}</span>
            <input id="custom-agent-effort" class="input-sm" data-agent-field="default_effort" value="${esc(draft.default_effort)}" /></label>
        </div>
        <label class="preference-row"><span>${words("支持严格只读模式", "Supports strict read-only")}</span>
          <span class="switch"><input type="checkbox" role="switch" data-agent-field="supports_strict_readonly" ${draft.supports_strict_readonly ? "checked" : ""}><span class="switch-track"></span></span></label>
        <label class="preference-row"><span>${words("启用该 Agent", "Agent enabled")}</span>
          <span class="switch"><input type="checkbox" role="switch" data-agent-field="enabled" ${draft.enabled ? "checked" : ""}><span class="switch-track"></span></span></label>
      </div>
      <footer class="staff-editor-foot">
        <button type="button" class="btn btn-sm-pad" data-action="close-custom-agent-editor">${label("cancel")}</button>
        <button type="button" class="btn btn-sm-pad btn-primary" data-action="save-custom-agent">${label("saveAgent")}</button>
      </footer>
    </section>
  </div>`;
}

function renderAgyEffortHint(): string {
  return `<p class="muted">${words("带强度后缀的型号（如 -high、-xhigh）和 Orchestrator 以型号为准。要调整强度，请选择对应型号。", "Models with an effort suffix (such as -high or -xhigh) and Orchestrator use the selected model's settings. Pick the variant you want.")}</p>`;
}

export function renderCampusLensDock(activeSection: "companies" | "staff"): string {
  const items: Array<{ id: "companies" | "staff"; icon: string; wideKey: string; narrowKey: string }> = [
    { id: "companies", icon: "🏙", wideKey: "campusPanorama", narrowKey: "campusLensShort" },
    { id: "staff", icon: "⚡", wideKey: "staffGallery", narrowKey: "staffLensShort" },
  ];
  return `<nav class="campus-lens-dock" aria-label="${label("humanResources")}">${items
    .map(
      (item) => `<button type="button" class="lens-pill ${activeSection === item.id ? "active" : ""}" data-hr-section="${item.id}" aria-pressed="${activeSection === item.id}">
        <span aria-hidden="true">${item.icon}</span>
        <span class="label-wide">${label(item.wideKey)}</span>
        <span class="label-narrow">${label(item.narrowKey)}</span>
      </button>`,
    )
    .join("")}</nav>`;
}

export interface CampusViewState {
  selectedVendor: RealBackendId;
  companyFilterBackend?: string;
  companyEditorDraft?: CompanyEditorDraft | null;
  selectedAgyCompany?: string | null;
  agyCompanyDraft?: { id: string; name: string; model: string; effort: string } | null;
  agyCompanySaving?: boolean;
  agyCompanyModels?: AgyCompanyModelsState;
  savingBackends: ReadonlySet<RealBackendId>;
  backendModels: Partial<Record<RealBackendId, BackendModelOption[]>>;
  modelsLoading: boolean;
  draft: (id: RealBackendId) => BackendDraftState;
  saved: (id: RealBackendId) => BackendConfigEntry;
  isDirty: (id: RealBackendId) => boolean;
}

export interface AgyCompanyModelsState {
  models: BackendModelOption[];
  loading: boolean;
  error?: string;
  fetchedAt?: number;
}

function renderAgyModelsStatus(companyId: string, state?: AgyCompanyModelsState): string {
  const status = state?.loading ? words("正在读取该账号的模型…", "Loading models for this account…")
    : state?.error ? esc(state.error)
    : state?.fetchedAt ? `${state.models.length} ${words("个账号可用模型", "models for this account")}`
    : words("尚未读取该账号的模型", "This account's models have not been loaded");
  return `<div class="section-head">
    <small class="muted" role="status">${status}</small>
    <button type="button" class="link-btn" data-action="refresh-agy-company-models" data-company="${esc(companyId)}"
      ${state?.loading ? "disabled" : ""}>↻ ${label("refresh")}</button>
  </div>`;
}

export function renderGlobalCompanies(snap: DashboardSnapshot, state: CampusViewState): string {
  const health = new Map(snap.backends.map((item) => [item.backend, item]));
  const usage = new Map((snap.global_usage_by_backend ?? []).map((item) => [item.key, item]));
  const vendorUsageMap = snap.global_usage_by_vendor ?? {};
  const now = Date.now();
  const companies = snap.agy_companies ?? [];
  const companyUsage = new Map((snap.agy_company_usage ?? []).map((item) => [item.key, item]));
  const filterBackend = state.companyFilterBackend ?? "all";
  const selectedVisible =
    !snap.companies ||
    snap.companies.some(
      (entry) =>
        entry.id === state.selectedAgyCompany &&
        (filterBackend === "all" || entry.backend === filterBackend),
    );
  const selectedCompany = selectedVisible
    ? companies.find((entry) => entry.id === state.selectedAgyCompany)
    : undefined;
  const legacyTitle = words("Antigravity · 本机默认", "Antigravity · Local default");

  const statusOf = (id: RealBackendId) => {
    const item = health.get(id);
    const cfg = snap.backend_configs?.[id];
    const enabled = cfg?.enabled !== false;
    const cooling = (item?.cooldown_until ?? 0) > now;
    const status = !enabled ? "disabled" : cooling ? "cooling" : item?.installed ? "online" : "notInstalled";
    return { item, cfg, enabled, cooling, status };
  };

  let onlineCount = 0;
  let disabledCount = 0;
  let coolingCount = 0;
  for (const id of REAL_BACKENDS) {
    const s = statusOf(id);
    if (s.status === "online") onlineCount += 1;
    else if (s.status === "disabled") disabledCount += 1;
    else if (s.status === "cooling") coolingCount += 1;
  }

  const sel: RealBackendId = REAL_BACKENDS.includes(state.selectedVendor) ? state.selectedVendor : "codex";
  const selStatus = statusOf(sel);
  const selUsage = sel === "agy" && snap.agy_company_usage ? companyUsage.get("agy") : usage.get(sel);
  const selVendorUsage = sel === "agy" && companies.length ? undefined : vendorUsageMap[sel];
  const selMeta = BACKEND_DISPLAY_META[sel] ?? { title: sel, roleHint: "" };
  const selStrict = selStatus.item?.supports_strict_readonly === 1;
  const selDraft = state.draft(sel);
  const selDirty = state.isDirty(sel);
  const selSaving = state.savingBackends.has(sel);
  const selModels = state.backendModels[sel] ?? [];
  const selMatched = !selDraft.defaultModel || selModels.some((m) => m.id === selDraft.defaultModel);
  const selCustom = selDraft.customMode || (Boolean(selDraft.defaultModel) && !selMatched);
  const selTitle = sel === "agy" ? legacyTitle : selMeta.title.split(" (")[0] ?? sel;

  const linksSvg = REAL_BACKENDS.map((id) => {
    const pos = CAMPUS_ANCHORS[id] ?? { x: 500, y: 310 };
    const st = statusOf(id);
    const isSel = id === sel && !selectedCompany;
    const cls = [
      "campus-link-path",
      isSel ? "is-selected" : "",
      st.status === "disabled" || st.status === "notInstalled" ? "is-dim" : "",
      st.cooling ? "is-cooling" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const cx = Math.round((500 + pos.x) / 2);
    const cy = Math.round((310 + pos.y) / 2) + (pos.y < 310 ? -24 : 24);
    return `<path class="${cls}" style="--company:${brand(id)}" d="M 500 310 Q ${cx} ${cy} ${pos.x} ${pos.y}" />`;
  }).join("");

  const buildingsHtml = REAL_BACKENDS.map((id) => {
    const pos = CAMPUS_ANCHORS[id] ?? { x: 500, y: 310 };
    const st = statusOf(id);
    const vTotals = id === "agy" && companies.length ? undefined : vendorUsageMap[id]?.totals;
    const agg = id === "agy" && snap.agy_company_usage ? companyUsage.get(id) : usage.get(id);
    const isSel = id === sel && !selectedCompany;
    const shortName = id === "agy" ? legacyTitle : (BACKEND_DISPLAY_META[id] ?? { title: id, roleHint: "" }).title.split(" (")[0] ?? id;
    const dotCls =
      st.status === "online" ? "st-ok" : st.cooling && st.enabled ? "st-warn" : "st-idle";
    const buildingPriced = vTotals ? vTotals.priced_turns : agg?.priced_turns ?? 0;
    const buildingCost = vTotals ? vTotals.known_cost_usd : agg?.known_cost_usd;
    const subTag =
      st.status === "disabled"
        ? `<span class="campus-tag-badge badge">${label("disabled")}</span>`
        : st.status === "notInstalled"
          ? `<span class="campus-tag-badge badge">${label("notInstalled")}</span>`
          : st.cooling
            ? `<span class="campus-tag-badge badge badge-warn">${label("cooling")}</span>`
            : id === "opencode" || st.item?.supports_strict_readonly === 0
              ? `<span class="campus-tag-badge badge badge-warn">${label("noReadonlyLock")}</span>`
              : buildingPriced
                ? `<span class="campus-tag-badge badge badge-ok">${esc(usd(buildingCost))}</span>`
                : "";

    const cls = [
      "campus-building-node",
      isSel ? "is-selected" : "",
      !st.enabled || st.status === "notInstalled" ? "is-disabled" : "",
      st.cooling && st.enabled ? "is-cooling" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return `<button type="button" class="${cls}" style="--company:${brand(id)};left:${(pos.x / 10).toFixed(2)}%;top:${(pos.y / 6.2).toFixed(2)}%" data-action="select-vendor" data-vendor="${id}" aria-pressed="${isSel}">
      <span class="campus-spotlight" aria-hidden="true"></span>
      <span class="campus-pedestal" aria-hidden="true"></span>
      <span class="campus-building-3d">${renderCampusBuilding(id, 78)}</span>
      <span class="campus-node-tag">
        <span class="campus-node-name"><i class="campus-status-dot ${dotCls}" aria-hidden="true"></i>${esc(shortName)}</span>
        ${subTag}
      </span>
    </button>`;
  }).join("");

  const modelOptionsHtml = [
    `<option value="" ${!selDraft.defaultModel && !selCustom ? "selected" : ""}>${words("CLI 默认", "CLI default")}</option>`,
    ...selModels.map((m) => {
      const base = m.label && m.label !== m.id ? `${m.label} · ${m.id}` : m.id;
      const suffix = m.source === "fallback" ? ` [${t("modelFallbackTag")}]` : "";
      return `<option value="${esc(m.id)}" ${!selCustom && selDraft.defaultModel === m.id ? "selected" : ""}>${esc(base)}${esc(suffix)}</option>`;
    }),
    `<option value="__custom__" ${selCustom ? "selected" : ""}>${words("自定义模型 ID...", "Custom model ID...")}</option>`,
  ].join("");

  const effortOptionsHtml = EFFORT_OPTIONS.map(
    (opt) => `<option value="${esc(opt.value)}" ${selDraft.defaultEffort === opt.value ? "selected" : ""}>${esc(opt.label)}</option>`,
  ).join("");

  const animated = getPreferences().animatedAvatars;

  return `<div class="tab-scroll-pane campus-page" role="region" aria-label="${label("campusPanorama")}" tabindex="0">
  <div class="campus-layout">
    <section class="campus-stage-card" aria-label="${label("campusPanorama")}">
      <div class="campus-stage-hud">
        <div class="campus-hud-chip">
          <span>${REAL_BACKENDS.length} ${words("家外包公司", "vendors")}</span>
          <span class="hud-sep">·</span>
          <span class="hud-ok">${esc(onlineCount)} ${label("online")}</span>
          ${disabledCount ? `<span class="hud-sep">·</span><span>${esc(disabledCount)} ${label("disabled")}</span>` : ""}
          ${coolingCount ? `<span class="hud-sep">·</span><span class="hud-warn">${esc(coolingCount)} ${label("cooling")}</span>` : ""}
        </div>
        <button type="button" class="btn btn-icon campus-hud-refresh" data-action="refresh-backends" title="${label("refresh")}">↻</button>
      </div>

      <div class="campus-viewport">
        <div class="campus-island">
          <div class="campus-platform" aria-hidden="true"></div>
          <svg class="campus-links-svg" viewBox="0 0 1000 620" preserveAspectRatio="none" aria-hidden="true">${linksSvg}</svg>
          <div class="campus-core-node" aria-hidden="true">${renderBrandLogoSvg(36)}</div>
          ${buildingsHtml}
        </div>
      </div>

      ${renderCampusLensDock("companies")}
    </section>

    ${selectedCompany ? renderAgyCompanyInspector(snap, state, selectedCompany) : `<aside class="panel-card campus-inspector" style="--company:${brand(sel)}" aria-label="${esc(selTitle)}">
      <div class="inspector-hero">
        <span class="status-badge status-${selStatus.status === "online" ? "ok" : selStatus.cooling && selStatus.enabled ? "warn" : "idle"}">${label(selStatus.status)}</span>
        <button type="button" role="switch" aria-checked="${selStatus.enabled}" aria-label="${esc(sel)} ON/OFF" class="company-toggle" data-action="toggle-company" data-backend="${sel}" ${selSaving ? "disabled" : ""}><i></i><span>${selStatus.enabled ? "ON" : "OFF"}</span></button>
        <div class="inspector-hero-stage">${renderCampusBuilding(sel, 112)}</div>
      </div>

      <div class="inspector-title-row">
        <div>
          <h3>${esc(selTitle)}</h3>
          ${sel === "agy" ? `<span class="badge">${words("旧配置", "Legacy")}</span>` : ""}
          <div class="muted mono inspector-version">${esc(selStatus.item?.version || selStatus.cfg?.defaultModel || "CLI")}</div>
        </div>
        ${
          selStrict || sel === "opencode" || selStatus.item?.supports_strict_readonly === 0
            ? `<span class="badge ${selStrict ? "badge-ok" : "badge-warn"}">${label(selStrict ? "readonlyQualified" : "noReadonlyLock")}</span>`
            : ""
        }
      </div>

      <p class="muted inspector-role-hint">${esc(selMeta.roleHint)}</p>

      <div class="inspector-controls">
        <div class="cfg-row-2">
          <label class="cfg-field">
            <span class="cfg-field-label">${words("模型", "Model")}</span>
            <select class="select-sm" data-cfg-model-select="${sel}" ${selSaving ? "disabled" : ""}>${modelOptionsHtml}</select>
          </label>
          <label class="cfg-field">
            <span class="cfg-field-label">${words("推理强度", "Effort")}</span>
            <select class="select-sm" data-cfg-effort="${sel}" ${selSaving ? "disabled" : ""}>${effortOptionsHtml}</select>
          </label>
        </div>
        ${sel === "agy" ? renderAgyEffortHint() : ""}
        ${
          selCustom
            ? `<div class="cfg-field">
                <input class="input-sm" data-cfg-model-custom="${sel}" value="${esc(selDraft.defaultModel)}" placeholder="${words("输入完整模型 ID", "Custom model ID")}" ${selSaving ? "disabled" : ""} />
              </div>`
            : ""
        }
        ${
          selDirty
            ? `<div class="inspector-dirty-bar">
                <button type="button" class="btn btn-sm-pad" data-action="reset-backend-cfg" data-backend="${sel}" ${selSaving ? "disabled" : ""}>${words("还原", "Reset")}</button>
                <button type="button" class="btn btn-sm-pad btn-primary" data-action="save-backend-cfg" data-backend="${sel}" ${selSaving ? "disabled" : ""}>${selSaving ? words("保存中…", "Saving…") : words("保存模型配置", "Save model")}</button>
              </div>`
            : ""
        }
      </div>

      ${(() => {
        if (!selVendorUsage) {
          return `<div class="inspector-metrics">
            <div><strong>${esc(selUsage?.turns ?? 0)}</strong><span>${label("turns")}</span></div>
            <div><strong>${esc(compact(selUsage?.total_tokens ?? 0))}</strong><span>tokens</span></div>
            <div><strong>${esc(selUsage?.priced_turns ? usd(selUsage.known_cost_usd) : "—")}</strong><span>${selUsage?.priced_turns ? "USD" : words("订阅未计价", "Subscription")}</span></div>
          </div>`;
        }
        const vt = selVendorUsage.totals;
        const vHitPct = vt.cache_hit_rate !== null ? Math.round(vt.cache_hit_rate * 100) : null;
        const vSpend = fmtSpendText(vt);
        const vModelsHtml = selVendorUsage.models
          .map((m) => {
            const mHit = m.cache_hit_rate !== null ? Math.round(m.cache_hit_rate * 100) : null;
            const mCost =
              m.priced_turns > 0 && m.known_cost_usd > 0
                ? `<span class="vendor-model-cost">${esc(usd(m.known_cost_usd))}</span>`
                : m.unpriced_turns > 0 && m.estimated_cost_usd > 0
                  ? `<span class="badge archive-est-chip">≈${esc(usd(m.estimated_cost_usd))}</span>`
                  : m.priced_turns > 0
                    ? `<span class="vendor-model-cost">$0.00</span>`
                    : `<span class="muted">—</span>`;
            const modelTitle = m.model?.trim() || t("vendorModelDefault");
            return `<article class="vendor-model-card">
              <header class="vendor-model-head">
                <strong class="mono" title="${esc(modelTitle)}">${esc(modelTitle)}</strong>
                <div class="pill-row">
                  <span class="badge">${esc(m.turns)} ${label("turns")}</span>
                  ${mHit !== null ? `<span class="badge archive-hit-chip">${label("archiveCacheHit")} ${esc(mHit)}%</span>` : ""}
                  ${mCost}
                </div>
              </header>
              <div class="vendor-model-sub">
                <strong title="${esc(fmtTokExact(m.total_tokens))}">${esc(fmtTokExact(m.total_tokens))}</strong>
                <span class="muted">${esc(fmtDurationHuman(m.duration_ms))} · ${esc(m.tool_calls_count)} ${words("工具", "tools")}</span>
              </div>
              <div class="vendor-model-metrics">
                <span title="${esc(fmtTokExact(m.uncached_input_tokens))}"><i>${label("archiveUncachedInput")}</i><b>${esc(compact(m.uncached_input_tokens))}</b></span>
                <span title="${esc(fmtTokExact(m.cache_read_tokens))}"><i>${label("archiveCacheRead")}</i><b>${esc(compact(m.cache_read_tokens))}</b></span>
                <span title="${esc(fmtTokExact(m.output_tokens))}"><i>${label("archiveOutputTokens")}</i><b>${esc(compact(m.output_tokens))}</b></span>
                ${m.cache_write_tokens > 0 ? `<span title="${esc(fmtTokExact(m.cache_write_tokens))}"><i>${label("archiveCacheWrite")}</i><b>${esc(compact(m.cache_write_tokens))}</b></span>` : ""}
                ${m.reasoning_tokens > 0 ? `<span title="${esc(fmtTokExact(m.reasoning_tokens))}"><i>${label("archiveReasoningTokens")}</i><b>${esc(compact(m.reasoning_tokens))}</b></span>` : ""}
              </div>
            </article>`;
          })
          .join("");
        return `<section class="inspector-billing-sec" aria-label="${label("vendorBillingStats")}">
          <div class="section-head">
            <span class="cfg-field-label">${label("vendorBillingStats")} · ${label("vendorTotalLabel")}</span>
            ${vHitPct !== null ? `<span class="badge archive-hit-chip">${label("archiveCacheHit")} ${esc(vHitPct)}%</span>` : ""}
          </div>
          <div class="inspector-metrics">
            <div>
              <strong>${esc(vt.turns)}</strong>
              <span>${label("turns")} · ${esc(vt.tool_calls_count)} ${words("工具", "tools")}</span>
            </div>
            <div>
              <strong title="${esc(fmtTokExact(vt.total_tokens))}">${esc(compact(vt.total_tokens))}</strong>
              <span>tokens</span>
            </div>
            <div>
              <strong title="${esc(vSpend.title)}">${esc(vSpend.text)}</strong>
              <span>${vt.priced_turns > 0 ? "USD" : vSpend.isEstimated ? words("参考估算", "Est.") : words("订阅未计价", "Subscription")}</span>
            </div>
          </div>
          ${
            vt.turns > 0
              ? `${vHitPct !== null ? `<div class="telemetry-cache-bar" title="${label("archiveCacheHit")} ${esc(vHitPct)}%"><i style="width:${esc(Math.min(100, Math.max(2, vHitPct)))}%"></i></div>` : ""}
                <div class="vendor-usage-kv-grid">
                  <div><span>${label("archiveUncachedInput")}</span><strong title="${esc(fmtTokExact(vt.uncached_input_tokens))}">${esc(fmtTokExact(vt.uncached_input_tokens))}</strong></div>
                  <div><span>${label("archiveCacheRead")}</span><strong title="${esc(fmtTokExact(vt.cache_read_tokens))}">${esc(fmtTokExact(vt.cache_read_tokens))}</strong></div>
                  ${vt.cache_write_tokens > 0 ? `<div><span>${label("archiveCacheWrite")}</span><strong>${esc(fmtTokExact(vt.cache_write_tokens))}</strong></div>` : ""}
                  <div><span>${label("archiveOutputTokens")}</span><strong title="${esc(fmtTokExact(vt.output_tokens))}">${esc(fmtTokExact(vt.output_tokens))}</strong></div>
                  ${vt.reasoning_tokens > 0 ? `<div><span>${label("archiveReasoningTokens")}</span><strong>${esc(fmtTokExact(vt.reasoning_tokens))}</strong></div>` : ""}
                  <div><span>${label("archiveExecDuration")}</span><strong>${esc(fmtDurationHuman(vt.duration_ms))}</strong></div>
                  ${vt.priced_turns > 0 ? `<div><span>${label("archiveKnownBill")}</span><strong>${esc(usd(vt.known_cost_usd))}</strong></div>` : ""}
                  ${vt.estimated_cost_usd > 0 ? `<div><span>${label("archiveEstBill")}</span><strong class="archive-est-chip" style="padding:0 5px;border-radius:5px;">≈${esc(usd(vt.estimated_cost_usd))}</strong></div>` : ""}
                </div>
                <div class="section-head" style="margin-top:4px;">
                  <span class="cfg-field-label">${label("vendorModelBreakdown")} (${esc(selVendorUsage.models.length)})</span>
                </div>
                <div class="vendor-model-usage-list">${vModelsHtml}</div>`
              : `<p class="muted inspector-empty-models">${label("vendorNoUsage")}</p>`
          }
        </section>`;
      })()}

      <div class="inspector-models-sec">
        <div class="section-head">
          <span class="cfg-field-label">${label("vendorEmployees")} (${esc(selModels.length)})</span>
          <button type="button" class="link-btn" data-action="refresh-models" ${state.modelsLoading ? "disabled" : ""}>${state.modelsLoading ? words("探测中…", "Loading…") : `↻ ${t("refresh")}`}</button>
        </div>
        <div class="inspector-models-grid">
          ${
            selModels.slice(0, 6).map(
              (m) => `<button type="button" class="inspector-mini-staff" data-action="inspect-vendor-staff" data-backend="${sel}" title="${esc(m.id)}">
                ${renderEmployeeAvatarSvg({ backend: sel, model: m.id, name: m.id, size: 32, animated })}
                <span>${esc(m.label || m.id)}</span>
              </button>`,
            ).join("") || `<span class="muted inspector-empty-models">${state.modelsLoading ? words("正在读取模型目录…", "Loading catalog…") : words("暂无探测模型 · 点击刷新", "No models cached · Click Refresh")}</span>`
          }
        </div>
      </div>

      <button type="button" class="btn btn-primary inspector-cta" data-action="edit-backend-rules" data-backend="${sel}">${label("configureRules")} ›</button>
    </aside>`}
  </div>
  ${renderCompanyRegistry(snap, filterBackend, selectedCompany?.id ?? null)}
  </div>
  ${renderCompanyEditorModal(snap, state.companyEditorDraft ?? null)}`;
}

function agyCompanyStatus(company: AgyCompanyView) {
  if (!company.enabled) return { text: label("disabled"), tone: "idle" };
  if (!company.account_available) return { text: words("凭据不可用", "Account unavailable"), tone: "idle" };
  if ((company.cooldown_until ?? 0) > Date.now()) return { text: label("cooling"), tone: "warn" };
  return { text: words("凭据已保存", "Account saved"), tone: "ok" };
}

function renderAgyCompanyInspector(snap: DashboardSnapshot, state: CampusViewState, company: AgyCompanyView): string {
  const status = agyCompanyStatus(company);
  const usage = snap.agy_company_usage?.find((entry) => entry.key === company.id);
  const members = (snap.staff_roster ?? []).filter((entry) => entry.company_id === company.id);
  const draft = state.agyCompanyDraft?.id === company.id ? state.agyCompanyDraft : {
    name: company.name, model: company.default_model ?? "", effort: company.default_effort ?? "",
  };
  const dirty = draft.name !== company.name || draft.model !== (company.default_model ?? "") ||
    draft.effort !== (company.default_effort ?? "");
  const disabled = state.agyCompanySaving ? "disabled" : "";
  const candidates = state.agyCompanyModels?.models ?? [];
  return `<aside class="panel-card campus-inspector" style="--company:${brand("agy")}" aria-label="${esc(company.name)}">
    <div class="inspector-hero">
      <span class="status-badge status-${status.tone}">${status.text}</span>
      <button type="button" role="switch" aria-checked="${company.enabled}" aria-label="${esc(company.name)} ON/OFF" class="company-toggle" data-action="toggle-agy-company" data-company="${esc(company.id)}" ${disabled}><i></i><span>${company.enabled ? "ON" : "OFF"}</span></button>
      <div class="inspector-hero-stage">${renderCampusBuilding("agy", 112)}</div>
    </div>
    <div class="inspector-title-row"><div><h3>${esc(company.name)}</h3>
      <div class="muted mono inspector-version">Antigravity CLI${company.account_hint ? ` · ${esc(company.account_hint)}` : ""}</div></div>
      <span class="badge badge-ok">${label("readonlyQualified")}</span>
    </div>
    <div class="inspector-controls">
      <label class="cfg-field"><span class="cfg-field-label">${words("公司名称", "Company name")}</span>
        <input class="input-sm" maxlength="48" data-agy-company-field="name" value="${esc(draft.name)}" ${disabled}></label>
      <div class="cfg-row-2">
        <label class="cfg-field"><span class="cfg-field-label">${words("默认模型", "Default model")}</span>
          <input class="input-sm" maxlength="160" list="agy-company-models" data-agy-company-field="model" value="${esc(draft.model)}" placeholder="${words("使用调度默认", "Use dispatch default")}" ${disabled}>
          <datalist id="agy-company-models">${candidates.map((m) => `<option value="${esc(m.id)}">${esc(m.label ?? m.id)}</option>`).join("")}</datalist></label>
        <label class="cfg-field"><span class="cfg-field-label">${words("默认推理强度", "Default effort")}</span>
          <select class="select-sm" data-agy-company-field="effort" ${disabled}>${EFFORT_OPTIONS.map((o) =>
            `<option value="${esc(o.value)}" ${o.value === draft.effort ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select></label>
      </div>
      ${renderAgyEffortHint()}
      ${renderAgyModelsStatus(company.id, state.agyCompanyModels)}
      <div class="inspector-dirty-bar"><button type="button" class="btn btn-sm-pad btn-primary"
        data-action="save-agy-company" data-company="${esc(company.id)}" ${state.agyCompanySaving || !dirty ? "disabled" : ""}>${words("保存公司配置", "Save company")}</button></div>
    </div>
    <div class="inspector-metrics">
      <div><strong>${esc(usage?.turns ?? 0)}</strong><span>${label("turns")}</span></div>
      <div><strong>${esc(compact(usage?.total_tokens ?? 0))}</strong><span>tokens</span></div>
      <div><strong>${esc(usage?.priced_turns ? usd(usage.known_cost_usd) : "—")}</strong><span>${usage?.priced_turns ? "USD" : words("订阅未计价", "Subscription")}</span></div>
    </div>
    <div class="inspector-models-sec">
      <div class="section-head"><span class="cfg-field-label">${words("旗下员工", "Employees")} (${members.length})</span>
        <button type="button" class="link-btn" data-action="open-staff-recruit" ${company.enabled ? "" : "disabled"}>+ ${label("recruitStaff")}</button></div>
      <div class="inspector-models-grid">${members.map((member) => `<button type="button" class="inspector-mini-staff" data-action="edit-staff-member" data-staff-id="${esc(member.id)}">
        ${renderEmployeeAvatarSvg({ backend: "agy", model: member.model, avatar: member.avatar, name: member.name, size: 32 })}<span>${esc(member.name)}<small class="muted">${esc(member.model || company.default_model || "")}</small></span>
      </button>`).join("") || `<span class="muted">${words("暂无员工", "No employees yet")}</span>`}</div>
    </div>
  </aside>`;
}

export function renderAgyCompanyImport(params: {
  open: boolean; loading: boolean; failed: boolean; saving: boolean;
  accounts: AgyAccountOption[]; companies: AgyCompanyView[]; picked: ReadonlySet<string>;
}): string {
  if (!params.open) return "";
  const existing = new Set(params.companies.map((entry) => entry.id));
  const accounts = params.accounts.filter((a) => !existing.has(`agy-${a.id}`));
  return `<div class="drawer-scrim staff-modal-scrim" data-action="close-agy-company-import">
    <section class="panel-card staff-editor-modal agy-company-import" role="dialog" aria-modal="true"
      aria-label="${words("添加账号公司", "Add account companies")}">
      <header class="section-head"><h3>${words("添加 Antigravity 外包公司", "Add Antigravity companies")}</h3>
        <button type="button" class="btn btn-icon" data-action="close-agy-company-import" aria-label="${label("cancel")}">×</button></header>
      <div class="staff-editor-form">
        <p class="muted">${words("每个已保存的账号只可添加一次，名称添加后可修改。", "Add each saved account once. You can rename the company afterwards.")}</p>
        ${params.loading ? `<p>${words("正在读取已保存的账号…", "Loading saved accounts…")}</p>`
          : params.failed ? `<p>${words("读取失败，请重新打开添加窗口。", "Could not load accounts. Reopen this dialog to retry.")}</p>`
          : !accounts.length ? `<p>${params.accounts.length ? words("已保存的账号都已添加。", "All saved accounts have been added.")
            : words("没有可添加的账号。请先在「账号切换」插件中保存账号。", "Save accounts in Antigravity Account Switch first.")}</p>`
          : accounts.map((a) => `<label class="preference-row"><span>${esc(a.email)}</span>
            <input type="checkbox" data-agy-company-account="${esc(a.id)}" ${params.picked.has(a.id) ? "checked" : ""} ${params.saving ? "disabled" : ""}></label>`).join("")}
      </div>
      <footer class="staff-editor-foot">
        <button type="button" class="btn btn-sm-pad" data-action="close-agy-company-import" ${params.saving ? "disabled" : ""}>${label("cancel")}</button>
        <button type="button" class="btn btn-sm-pad btn-primary" data-action="add-agy-companies" ${params.saving || !params.picked.size ? "disabled" : ""}>${words("添加所选公司", "Add selected")} (${params.picked.size})</button>
      </footer>
    </section>
  </div>`;
}

export interface StaffEditorDraft {
  mode: "create" | "edit";
  id: string;
  name: string;
  title: string;
  avatar: StaffAvatarId;
  backend: RealBackendId;
  model: string;
  effort: string;
  role: WorkerRole;
  capability: CapabilityTag;
  identity_id: string;
  company_id?: string;
  legacyAgy?: boolean;
  bio: string;
  enabled: boolean;
}

const STAFF_AVATAR_CHOICES: Array<{ id: StaffAvatarId; label: () => string }> = [
  { id: "aria", label: () => "Aria" },
  { id: "leo", label: () => "Leo" },
  { id: "theo", label: () => "Theo" },
  { id: "jules", label: () => "Jules" },
  { id: "mia", label: () => "Mia" },
  { id: "ruolan", label: () => words("若岚", "Ruolan") },
  { id: "zimo", label: () => words("子墨", "Zimo") },
  { id: "xiaoman", label: () => words("小满", "Xiaoman") },
  { id: "ache", label: () => words("阿澈", "Ache") },
  { id: "mingyuan", label: () => words("明远", "Mingyuan") },
];

export function renderStaffEditorModal(params: {
  draft: StaffEditorDraft | null;
  catalog: Partial<Record<RealBackendId, BackendModelOption[]>>;
  busy: boolean;
  loadingModels: boolean;
  agyCompanies?: AgyCompanyView[];
  companies?: RegisteredCompanyView[];
  customAgents?: CustomAgentSummary[];
  agyCompanyModels?: AgyCompanyModelsState;
  identities?: Record<string, ResolvedDispatchIdentity>;
}): string {
  const d = params.draft;
  if (!d) return "";
  const isCreate = d.mode === "create";
  const customBackends = (params.customAgents ?? [])
    .filter((agent) => agent.enabled && typeof agent.id === "string" && agent.id.startsWith("custom:"))
    .map((agent) => agent.id);
  const backendIds = [...REAL_BACKENDS, ...customBackends].filter((id, idx, arr) => arr.indexOf(id) === idx);
  if (d.backend && !backendIds.includes(d.backend)) backendIds.push(d.backend);
  // Only fall back to the legacy AGY company list when the server has no generic registry yet.
  const legacyAgySource = params.companies === undefined && d.backend === "agy";
  const companyOptions: Array<{ id: string; name: string; enabled: boolean; default_model?: string | null; default_effort?: string | null }> =
    (legacyAgySource
      ? (params.agyCompanies ?? []).map((entry) => ({ ...entry, backend: "agy" as const }))
      : (params.companies ?? []))
      .filter((entry) => (("backend" in entry ? entry.backend : "agy") === d.backend))
      .map((entry) => ({ id: entry.id, name: entry.name, enabled: entry.enabled, default_model: entry.default_model, default_effort: entry.default_effort }));
  const company = companyOptions.find((entry) => entry.id === d.company_id);
  const models = d.company_id
    ? params.agyCompanyModels?.models ?? params.catalog[d.backend] ?? []
    : params.catalog[d.backend] ?? [];
  const hasMatch = Boolean(d.model) && models.some((m) => m.id === d.model);
  const disabled = params.busy ? "disabled" : "";
  const companyDefault = words("使用公司默认", "Use company default");
  const identityId = d.identity_id || d.role;
  const identity = params.identities?.[identityId];
  const selectedTemplate = d.identity_id ? params.identities?.[d.identity_id] : undefined;
  const enabledIdentities = Object.values(params.identities ?? {}).filter((item) => item.enabled);
  const selectedUnavailable = Boolean(d.identity_id && (!selectedTemplate || !selectedTemplate.enabled));
  const isWritableRole = d.role === "author" || d.role === "worker";
  const isProtectedReadonly = Boolean(
    d.identity_id && selectedTemplate?.enabled && isReadonlyBuiltinIdentity(d.identity_id),
  );
  const templateNoticeHtml = (() => {
    if (!d.identity_id) return "";
    if (selectedUnavailable) {
      return `<div class="staff-template-notice is-warn" role="status">${words(
        `历史模板 @${d.identity_id} 已停用或不存在；可直接保留原配置或切回「按默认执行权限」清除。默认派发将回退到 ${d.role}。`,
        `Template @${d.identity_id} is disabled or missing. Keep it or select "From the execution role" to clear; default dispatch falls back to ${d.role}.`,
      )}</div>`;
    }
    if (isProtectedReadonly && isWritableRole) {
      const effectiveReadonlyRole =
        selectedTemplate!.base_role === "researcher" || selectedTemplate!.base_role === "verifier"
          ? selectedTemplate!.base_role
          : "verifier";
      return `<div class="staff-template-notice is-info" role="status">${words(
        `实际派发提示：模板 @${selectedTemplate!.id} 受内置只读保护。未显式覆盖权限派发该员工时，本次执行将收紧为 ${effectiveReadonlyRole}（只读），员工档案中的默认执行权限 ${d.role} 保持不变。`,
        `Dispatch note: Template @${selectedTemplate!.id} has built-in read-only protection. Default dispatches without explicit role/identity will run read-only as '${effectiveReadonlyRole}', while keeping saved default role '${d.role}'.`,
      )}</div>`;
    }
    if (selectedTemplate?.enabled && !isWritableRole && (selectedTemplate.base_role === "author" || selectedTemplate.base_role === "worker")) {
      return `<div class="staff-template-notice is-info" role="status">${words(
        `权限说明：该员工默认执行权限为只读（${d.role}），套用模板 @${selectedTemplate.id}（${selectedTemplate.base_role}）仅借用岗位 Skill 与指引，不会将只读员工升级为可写。`,
        `Permission note: Employee default role is read-only ('${d.role}'). Applying template @${selectedTemplate.id} ('${selectedTemplate.base_role}') only borrows skills/guidance and will not upgrade to writable.`,
      )}</div>`;
    }
    if (selectedTemplate?.enabled && isWritableRole && (selectedTemplate.base_role === "verifier" || selectedTemplate.base_role === "researcher")) {
      return `<div class="staff-template-notice" role="status">${words(
        `权限说明：模板 @${selectedTemplate.id} 无内置只读保护，未显式覆盖时按员工默认执行权限（${d.role}）派发并借用其岗位 Skill。`,
        `Permission note: Template @${selectedTemplate.id} has no built-in read-only lock; default dispatches use saved role '${d.role}' while borrowing its skills.`,
      )}</div>`;
    }
    return "";
  })();
  return `<div class="drawer-scrim staff-modal-scrim" role="presentation" data-action="close-staff-modal">
    <section class="panel-card staff-editor-modal" role="dialog" aria-modal="true" aria-label="${isCreate ? label("recruitStaff") : label("editProfile")}">
      <header class="section-head">
        <h3>${isCreate ? label("recruitStaff") : `${label("editProfile")} · ${esc(d.name || d.id)}`}</h3>
        <button type="button" class="btn btn-icon" data-action="close-staff-modal" aria-label="${label("cancel")}">×</button>
      </header>
      <div class="staff-editor-form">
        <div class="cfg-field">
          <span class="cfg-field-label">${label("staffAvatar")}</span>
          <div class="staff-avatar-picker" role="radiogroup" aria-label="${label("staffAvatar")}">
            ${STAFF_AVATAR_CHOICES.map(
              (ch) => `<button type="button" class="avatar-choice-btn ${d.avatar === ch.id ? "is-selected" : ""}" data-action="pick-staff-avatar" data-avatar="${ch.id}" aria-pressed="${d.avatar === ch.id}" ${disabled}>
                ${renderEmployeeAvatarSvg({ backend: d.backend, avatar: ch.id, model: d.model, name: ch.id, role: d.role, size: 42 })}
                <span>${ch.label()}</span>
              </button>`,
            ).join("")}
          </div>
        </div>
        <div class="cfg-row-2">
          <div class="cfg-field">
            <label class="cfg-field-label" for="staff-edit-name">${label("staffName")}</label>
            <input id="staff-edit-name" class="input-sm" value="${esc(d.name)}" placeholder="例如 Aria" ${disabled} />
          </div>
          <div class="cfg-field">
            <label class="cfg-field-label" for="staff-edit-title">${label("staffTitle")}</label>
            <input id="staff-edit-title" class="input-sm" value="${esc(d.title)}" placeholder="例如 全栈核心开发" ${disabled} />
          </div>
        </div>
        <div class="cfg-row-2">
          <div class="cfg-field">
            <label class="cfg-field-label" for="staff-edit-backend">${label("staffVendor")}</label>
            <select id="staff-edit-backend" class="select-sm" data-staff-field="backend" ${disabled}>
              ${backendIds.map((b) => `<option value="${esc(b)}" ${d.backend === b ? "selected" : ""}>${esc((BACKEND_DISPLAY_META[b as RealBackendId] ?? { title: b, roleHint: "" }).title)}</option>`).join("")}
            </select>
          </div>
          <div class="cfg-field">
            <label class="cfg-field-label" for="staff-edit-effort">${label("staffEffort")}</label>
            <select id="staff-edit-effort" class="select-sm" ${disabled}>
              ${EFFORT_OPTIONS.map((opt) => `<option value="${esc(opt.value)}" ${d.effort === opt.value ? "selected" : ""}>${company && !opt.value ? companyDefault : esc(opt.label)}</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="cfg-field">
          <label class="cfg-field-label" for="staff-edit-company">${label("staffCompany")}</label>
          <select id="staff-edit-company" class="select-sm" data-staff-field="company" ${disabled}>
            <option value="" ${!d.company_id ? "selected" : ""}>${label("useDefaultCompany")}</option>
            ${companyOptions.map((entry) => `<option value="${esc(entry.id)}"${d.company_id === entry.id ? " selected" : ""}${entry.enabled ? "" : " disabled"}>${esc(entry.name)}${entry.enabled ? "" : ` (${label("disabled")})`}</option>`).join("")}
          </select>
        </div>
        <div class="cfg-row-2">
          <div class="cfg-field">
            <label class="cfg-field-label" for="staff-edit-model-select">${label("staffModel")} ${!d.company_id && params.loadingModels ? `(${words("加载中", "loading")}…)` : ""}</label>
            <select id="staff-edit-model-select" class="select-sm" data-staff-field="model-select" ${disabled}>
              ${company ? `<option value="" ${!d.model ? "selected" : ""}>${companyDefault}${company.default_model ? ` · ${esc(company.default_model)}` : ""}</option>` : ""}
              ${models.map((m) => `<option value="${esc(m.id)}" ${hasMatch && d.model === m.id ? "selected" : ""}>${esc(m.label && m.label !== m.id ? `${m.label} · ${m.id}` : m.id)}</option>`).join("")}
              <option value="__custom__" ${!hasMatch && (!company || d.model) ? "selected" : ""}>${words("手动输入模型 ID…", "Custom model ID…")}</option>
            </select>
          </div>
          <div class="cfg-field">
            <label class="cfg-field-label" for="staff-edit-model">${words("模型 ID（可直接修改）", "Model ID")}</label>
            <input id="staff-edit-model" class="input-sm" value="${esc(d.model)}" placeholder="${company ? companyDefault : "例如 gpt-6.2-sol"}" ${disabled} />
          </div>
        </div>
        ${d.backend === "codex" && !params.loadingModels && models.length === 0
          ? `<p class="muted">${words("未读到 Codex 模型目录，可手动输入模型 ID。", "No Codex models were loaded. You can enter a model ID manually.")}</p>` : ""}
        ${d.backend === "agy" ? renderAgyEffortHint() : ""}
        ${company ? renderAgyModelsStatus(company.id, params.agyCompanyModels) : ""}
        <div class="cfg-row-2">
          <div class="cfg-field">
            <label class="cfg-field-label" for="staff-edit-role">${label("staffRole")}</label>
            <select id="staff-edit-role" class="select-sm" aria-describedby="staff-role-hint" ${disabled}>
              <option value="author" ${d.role === "author" ? "selected" : ""}>${words("工程实现 · 可写，默认独立工作树", "Implement · writable, separate worktree by default")}</option>
              <option value="verifier" ${d.role === "verifier" ? "selected" : ""}>${words("审校验收 · 只读", "Review · read-only")}</option>
              <option value="researcher" ${d.role === "researcher" ? "selected" : ""}>${words("调研分析 · 只读", "Research · read-only")}</option>
              <option value="worker" ${d.role === "worker" ? "selected" : ""}>${words("通用协作 · 可写，默认当前工作区", "General work · writable, current workspace by default")}</option>
            </select>
            <small id="staff-role-hint" class="muted">${words("决定默认读写模式。实际能用哪些工具和文件，由 CLI 的运行配置和权限模式决定。", "Sets the default read or write mode. The CLI profile and permission mode govern actual tool and file access.")}</small>
          </div>
          <div class="cfg-field">
            <label class="cfg-field-label" for="staff-edit-cap">${label("staffCapability")}</label>
            <select id="staff-edit-cap" class="select-sm" aria-describedby="staff-cap-hint" ${disabled}>
              <option value="architect" ${d.capability === "architect" ? "selected" : ""}>architect (${label("architect")})</option>
              <option value="author" ${d.capability === "author" ? "selected" : ""}>author (${label("implement")})</option>
              <option value="verifier" ${d.capability === "verifier" ? "selected" : ""}>verifier (${label("review")})</option>
              <option value="research" ${d.capability === "research" ? "selected" : ""}>research (${label("research")})</option>
              <option value="enterprise" ${d.capability === "enterprise" ? "selected" : ""}>enterprise (${words("协同", "Collaboration")})</option>
              <option value="fanout" ${d.capability === "fanout" ? "selected" : ""}>fanout (${words("并发", "Fanout")})</option>
            </select>
            <small id="staff-cap-hint" class="muted">${words("供自动选后端和筛选后备后端。不会改变已绑定的 CLI，也不会增加权限。", "Used for automatic routing and fallback. Cannot change the bound CLI or grant permissions.")}</small>
          </div>
        </div>
        <div class="cfg-field">
          <label class="cfg-field-label" for="staff-edit-identity">${words("岗位模板", "Role Template")}</label>
          <select id="staff-edit-identity" class="select-sm" aria-describedby="staff-identity-hint" ${disabled}>
            <option value="" ${!d.identity_id ? "selected" : ""}>${words("按默认执行权限", "From the execution role")} · ${esc(d.role)}</option>
            ${enabledIdentities.map((item) => `<option value="${esc(item.id)}" ${d.identity_id === item.id ? "selected" : ""}>${esc(item.label)} · @${esc(item.id)} (${esc(item.base_role)})</option>`).join("")}
            ${selectedUnavailable ? `<option value="${esc(d.identity_id)}" selected>${selectedTemplate ? words("已停用模板", "Disabled template") : words("原模板（当前不可选）", "Existing template (unavailable)")} · @${esc(d.identity_id)}</option>` : ""}
          </select>
          ${templateNoticeHtml}
          <small id="staff-identity-hint" class="muted">${words("按模板共享岗位 Skill。在「团队架构 → ⚙ 高级规则」中编辑。", "Workers share skills from a template under Team Flow → ⚙ Advanced Rules.")}${identity?.enabled && identity.skill_paths?.length ? ` ${words("当前已配置：", "Configured:")} ${identity.skill_paths.length} ${words("项。", "skills.")}` : ""}</small>
        </div>
        <div class="cfg-field">
          <label class="cfg-field-label" for="staff-edit-bio">${label("staffBio")}</label>
          <input id="staff-edit-bio" class="input-sm" value="${esc(d.bio)}" placeholder="${words("例如 专注架构规划、模块边界与方案评审", "Specialty description")}" ${disabled} />
        </div>
        <label class="preference-row">
          <span>${words("启用该员工（可被调度与招募）", "Active for dispatch")}</span>
          <span class="switch"><input type="checkbox" role="switch" id="staff-edit-enabled" ${d.enabled ? "checked" : ""} ${disabled}><span class="switch-track"></span></span>
        </label>
      </div>
      <footer class="staff-editor-foot">
        <div>${!isCreate ? `<button type="button" class="btn btn-sm-pad btn-danger" data-action="delete-staff-member" data-staff-id="${esc(d.id)}" ${disabled}>${label("dismissStaff")}</button>` : ""}</div>
        <div class="pill-row">
          <button type="button" class="btn btn-sm-pad" data-action="close-staff-modal" ${disabled}>${label("cancel")}</button>
          <button type="button" class="btn btn-sm-pad btn-primary" data-action="save-staff-member" ${disabled}>${isCreate ? label("addStaff") : label("saveStaff")}</button>
        </div>
      </footer>
    </section>
  </div>`;
}

export interface TeamFlowViewOptions {
  teamFlow?: TeamFlowProfile | null;
  hostContext?: HostContext | null;
  saving?: boolean;
  workflowSection?: "technical" | "deliverables";
  deliverablePanel?: string;
}

function hostDisplayLabel(host: HostContext["host"]): string {
  switch (host) {
    case "antigravity":
      return "Antigravity";
    case "gemini-app":
      return "Gemini App";
    case "codex":
      return "Codex";
    case "workbuddy":
      return "WorkBuddy";
    case "cursor":
      return "Cursor";
    case "claude-code":
      return "Claude Code";
    case "http":
      return "HTTP";
    default:
      return "Host";
  }
}

export function renderGlobalStaff(
  snap: DashboardSnapshot,
  _catalog: Partial<Record<RealBackendId, BackendModelOption[]>>,
  filter: string,
  query: string,
  _loading: boolean,
  flowOptions: TeamFlowViewOptions = {},
): string {
  const deliverables = flowOptions.workflowSection === "deliverables";
  const sectionNav = `<nav class="dwf-structure-tabs" aria-label="${words("团队架构分类", "Team architecture sections")}">
    <button type="button" class="filter-pill ${deliverables ? "" : "active"}" data-team-structure-tab="technical" aria-pressed="${!deliverables}">${words("技术协作", "Technical collaboration")}</button>
    <button type="button" class="filter-pill ${deliverables ? "active" : ""}" data-team-structure-tab="deliverables" aria-pressed="${deliverables}">${words("通用工作流", "General workflows")}</button></nav>`;
  if (deliverables) {
    return `<div class="tab-scroll-pane staff-gallery-pane team-flow-page dwf-architecture-page">
      <header class="panel-card team-flow-header"><h2 class="section-title">${label("staffGallery")}</h2>${sectionNav}</header>
      ${flowOptions.deliverablePanel ?? ""}
      <div class="campus-dock-float">${renderCampusLensDock("staff")}</div>
    </div>`;
  }
  const health = new Map(snap.backends.map((item) => [item.backend, item]));
  const usageByBackend = new Map((snap.global_usage_by_backend ?? []).map((item) => [item.key, item]));
  const agyCompanies = new Map<string, { name: string; default_model: string | null; default_effort: string | null }>();
  for (const entry of snap.agy_companies ?? []) agyCompanies.set(entry.id, entry);
  for (const entry of snap.companies ?? []) {
    if (!agyCompanies.has(entry.id)) agyCompanies.set(entry.id, entry);
  }
  const capabilityLabels: Record<CapabilityTag, string> = {
    architect: "architect",
    author: "implement",
    verifier: "review",
    research: "research",
    enterprise: "enterpriseCap",
    fanout: "fanoutCap",
  };
  const filterCapabilities: CapabilityTag[] = ["architect", "author", "verifier", "research", "enterprise"];
  const matches = (value: string) => value.toLowerCase().includes(query.trim().toLowerCase());
  const animated = getPreferences().animatedAvatars;

  const roster: StaffRosterMember[] = snap.staff_roster ?? [];
  const performanceByStaff = new Map((snap.staff_performance ?? []).map((entry) => [entry.staff_id, entry]));

  const isStrictReadonlyBackend = (backend: RealBackendId) =>
    isStrictReadonlyBackendFromHealth(backend, health.get(backend), snap.custom_agents);
  const effectiveRoleOf = (member: StaffRosterMember) =>
    resolveStaffEffectiveRole(member, snap.dispatch_policy?.identities);
  const isMemberStrictReadonly = (member: StaffRosterMember) => {
    const role = effectiveRoleOf(member);
    return member.enabled && (role === "verifier" || role === "researcher") && isStrictReadonlyBackend(member.backend);
  };
  const isMemberFormalReviewEligible = (member: StaffRosterMember) =>
    member.enabled && isFormalReviewerRole(effectiveRoleOf(member)) && isStrictReadonlyBackend(member.backend);
  const isMemberExecuteEligible = (member: StaffRosterMember) => {
    const role = effectiveRoleOf(member);
    return member.enabled && (role === "author" || role === "worker");
  };
  const vendorTitleFor = (member: { backend: RealBackendId; company_id?: string | null }) => {
    const company = agyCompanies.get(member.company_id ?? "");
    return company?.name ?? (
      member.backend === "agy"
        ? (getLanguage() === "en" ? "Antigravity · Default" : "Antigravity · 默认")
        : BACKEND_DISPLAY_META[member.backend]?.title.split(" (")[0] ?? member.backend
    );
  };
  const effectiveModelOf = (member: { backend: RealBackendId; company_id?: string | null; model?: string | null }) =>
    member.model?.trim() || agyCompanies.get(member.company_id ?? "")?.default_model || snap.effective_defaults?.[member.backend]?.model || "";
  const vendorFamilyOf = (member: { backend: RealBackendId; company_id?: string | null; model?: string | null }) =>
    inferVendorFamily(member.backend, effectiveModelOf(member) || null);
  const isEconomyHint = (member: StaffRosterMember) => {
    const m = effectiveModelOf(member).toLowerCase();
    return m.includes("flash") || m.includes("free") || m.includes("mini") || member.backend === "codebuddy" || member.backend === "qoder";
  };

  const hostContext: HostContext = flowOptions.hostContext ?? snap.host_context ?? detectHostContext({
    dataDir: snap.data_dir,
    transport: "http",
  });
  const teamFlow = flowOptions.teamFlow ?? snap.team_flow ?? buildDefaultTeamFlowProfile(roster, snap.dispatch_policy?.identities);
  const activeMode = teamFlow.active_mode;
  const modeCfg = teamFlow.modes[activeMode];
  const saving = Boolean(flowOptions.saving);

  const resolveSlotMember = (slot: TeamFlowSlotRef): StaffRosterMember | undefined =>
    roster.find((member) =>
      matchesTeamFlowSlot(
        {
          staff_id: member.id,
          backend: member.backend,
          company_id: member.company_id ?? null,
          model: member.model || null,
          effort: member.effort ?? null,
        },
        slot,
      ),
    );

  const councilCandidates = roster.map(rosterMemberToCouncilCandidate);
  const rosterById = new Map(roster.map((m) => [m.id, m]));
  const councilResolution = resolveCouncilParticipants(modeCfg, councilCandidates, hostContext, {
    isEligible: (cand) => Boolean(rosterById.get(cand.staff_id)?.enabled),
  });
  const skippedCouncilReasons = new Map(councilResolution.skipped.map((item) => [item.staff_id, item.reason]));
  const activeCouncilIds = new Set<string>(
    [councilResolution.primary_external?.staff_id, councilResolution.secondary_external?.staff_id].filter(
      (id): id is string => Boolean(id),
    ),
  );

  const primaryExecuteSlot = modeCfg.execute_slots[0];
  const primaryExecuteMember = primaryExecuteSlot ? resolveSlotMember(primaryExecuteSlot) : undefined;
  const primaryExecuteEligible = primaryExecuteMember ? isMemberExecuteEligible(primaryExecuteMember) : false;
  const primaryExecuteFamily = primaryExecuteMember
    ? vendorFamilyOf(primaryExecuteMember)
    : primaryExecuteSlot
      ? inferVendorFamily(primaryExecuteSlot.backend, primaryExecuteSlot.model)
      : null;

  const primaryReviewSlot = modeCfg.review_slots[0];
  const primaryReviewMember = primaryReviewSlot ? resolveSlotMember(primaryReviewSlot) : undefined;
  const primaryReviewFamily = primaryReviewMember
    ? vendorFamilyOf(primaryReviewMember)
    : primaryReviewSlot
      ? inferVendorFamily(primaryReviewSlot.backend, primaryReviewSlot.model)
      : null;
  const primaryReviewRole = primaryReviewMember ? effectiveRoleOf(primaryReviewMember) : null;
  const primaryReviewEligible = primaryReviewMember ? isMemberFormalReviewEligible(primaryReviewMember) : false;
  const sameBackendBlocked = Boolean(
    primaryExecuteMember &&
    primaryReviewMember &&
    primaryExecuteMember.backend === primaryReviewMember.backend,
  );
  const crossVendorGateOk = Boolean(
    primaryExecuteEligible &&
    primaryReviewEligible &&
    primaryExecuteFamily &&
    primaryReviewFamily &&
    !sameBackendBlocked &&
    primaryExecuteFamily !== primaryReviewFamily,
  );
  const gateDetailText = !primaryExecuteSlot || !primaryReviewSlot
    ? words("需先配置执行与审校首选席位", "Assign execute and review slots")
    : !primaryExecuteMember || !primaryExecuteEligible
      ? words("执行首选需为已启用的实现席位", "Primary executor must be an enabled writer")
      : !primaryReviewMember || !primaryReviewMember.enabled
        ? words("审校首选席位不可用或已停用", "Primary reviewer is unavailable or disabled")
        : !primaryReviewRole || !isFormalReviewerRole(primaryReviewRole)
          ? words("调研/非审校席不可用于正式审校（仅支持 verifier）", "Non-verifier role cannot perform formal review (requires verifier)")
          : !primaryReviewEligible
            ? words("审校首选缺少只读资质", "Primary reviewer lacks strict read-only lock")
            : sameBackendBlocked || primaryExecuteFamily === primaryReviewFamily
              ? words(`同厂商 (${primaryReviewFamily}) 将触发门禁拦截`, `Same vendor (${primaryReviewFamily}) blocked by gate`)
              : words(`${primaryExecuteFamily} ↔ ${primaryReviewFamily} · 严格只读`, `${primaryExecuteFamily} ↔ ${primaryReviewFamily} · strict read-only`);

  const renderSlotControls = (station: "council" | "execute" | "review", idx: number, total: number) => `<div class="flow-slot-actions">
    <button type="button" class="btn-mini-icon" data-action="flow-move-slot" data-station="${station}" data-index="${idx}" data-dir="up" ${idx === 0 || saving ? "disabled" : ""} aria-label="${words("上移", "Move up")}">↑</button>
    <button type="button" class="btn-mini-icon" data-action="flow-move-slot" data-station="${station}" data-index="${idx}" data-dir="down" ${idx >= total - 1 || saving ? "disabled" : ""} aria-label="${words("下移", "Move down")}">↓</button>
    <button type="button" class="btn-mini-icon is-remove" data-action="flow-remove-slot" data-station="${station}" data-index="${idx}" ${saving ? "disabled" : ""} aria-label="${words("移出", "Remove")}">×</button>
  </div>`;

  const renderCouncilSummaryCard = (candidate: { staff_id: string; name: string; backend: RealBackendId; company_id: string | null; role: WorkerRole; model: string | null } | null, emptyText: string) => {
    if (!candidate) {
      return `<div class="flow-council-seat is-empty"><span class="muted">${emptyText}</span></div>`;
    }
    const member = rosterById.get(candidate.staff_id);
    const vf = member ? vendorFamilyOf(member) : inferVendorFamily(candidate.backend, candidate.model);
    return `<div class="flow-council-seat" style="--company:${brand(candidate.backend)}">
      ${renderEmployeeAvatarSvg({ backend: candidate.backend, avatar: member?.avatar, model: candidate.model ?? undefined, name: candidate.name, role: candidate.role, size: 34, animated })}
      <div class="flow-council-seat-info">
        <strong>${esc(candidate.name)}</strong>
        <small class="mono muted">${esc(vendorTitleFor(candidate))} · ${esc(vf)}</small>
      </div>
    </div>`;
  };

  const councilLeftHtml = !modeCfg.council_enabled
    ? `<div class="flow-council-seat is-empty"><span class="muted">${words("定案开关已关闭（直达 ② 研发执行）", "Council disabled (straight to ② Execute)")}</span></div>`
    : councilResolution.host_participates
      ? `<div class="flow-council-seat is-host-seat">
          <span class="flow-host-badge">🪟</span>
          <div class="flow-council-seat-info">
            <strong>${label("currentHostWindow")}</strong>
            <small class="mono">${esc(hostDisplayLabel(hostContext.host))}${hostContext.vendor_family ? ` · ${esc(hostContext.vendor_family)}` : ""}</small>
          </div>
        </div>`
      : renderCouncilSummaryCard(councilResolution.primary_external, words("等待 ① 异厂商外脑", "Assign external brain #1"));

  const councilRightHtml = !modeCfg.council_enabled
    ? ""
    : councilResolution.host_participates
      ? renderCouncilSummaryCard(councilResolution.primary_external, words("请从池中拖入异厂商外脑", "Assign distinct-vendor brain"))
      : renderCouncilSummaryCard(councilResolution.secondary_external, words("请再加入不同厂商外脑", "Add 2nd distinct vendor"));

  const renderSlotList = (station: "council" | "execute" | "review", slots: TeamFlowSlotRef[]) => {
    if (slots.length === 0) {
      return `<div class="flow-drop-empty" data-flow-drop="${station}">${words("拖入上方或点击下方卡片加入", "Drop card here or use quick assign below")}</div>`;
    }
    return slots
      .map((slot, idx) => {
        const member = resolveSlotMember(slot);
        const slotBackend = member?.backend ?? slot.backend;
        const slotName = member?.name ?? `${slot.backend}${slot.company_id ? ` (${slot.company_id})` : ""}`;
        const slotModel = member ? effectiveModelOf(member) : (slot.model ?? "");
        const slotEffort = member?.effort ?? slot.effort ?? "";
        const vf = member ? vendorFamilyOf(member) : inferVendorFamily(slotBackend, slotModel);
        const skipReason = member ? skippedCouncilReasons.get(member.id) : undefined;
        const isActiveCouncil = station === "council" && member && activeCouncilIds.has(member.id);
        const isHostSkipped = station === "council" && skipReason === "same_vendor_as_host";
        const memberEffRole = member ? effectiveRoleOf(member) : null;
        const slotDisabledBad = (station === "execute" || station === "review") && member && !member.enabled;
        const execRoleBad = station === "execute" && member && member.enabled && !isMemberExecuteEligible(member);
        const reviewRoleBad = station === "review" && member && memberEffRole !== null && !isFormalReviewerRole(memberEffRole);
        const reviewRoBad = station === "review" && member && memberEffRole !== null && isFormalReviewerRole(memberEffRole) && !isStrictReadonlyBackend(member.backend);
        const reviewSameVendor = station === "review" && Boolean(
          (primaryExecuteMember && member && primaryExecuteMember.backend === member.backend) ||
          (primaryExecuteFamily && vf === primaryExecuteFamily),
        );
        const tierLabel =
          station === "council"
            ? (isActiveCouncil ? words("已选中", "Selected") : `#${idx + 1}`)
            : station === "execute"
              ? (idx === 0 ? words("首选", "Primary") : `${words("替补", "Backup")} ${idx}`)
              : (idx === 0 ? words("首选 · 只读", "Primary · RO") : `${words("替补", "Backup")} ${idx}`);
        const tierCls =
          station === "execute" && idx === 0
            ? "is-primary-exec"
            : station === "review" && idx === 0
              ? "is-primary-rev"
              : "";
        return `<div class="flow-slot-card ${tierCls}${isHostSkipped ? " is-host-skipped" : ""}${isActiveCouncil ? " is-council-active" : ""}" style="--company:${brand(slotBackend)}">
          <div class="flow-slot-avatar">
            ${renderEmployeeAvatarSvg({ backend: slotBackend, avatar: member?.avatar, model: slotModel, name: slotName, role: member?.role ?? "worker", size: 36, animated })}
          </div>
          <div class="flow-slot-body">
            <div class="flow-slot-top">
              <span class="badge ${tierCls ? "badge-accent" : ""}">${tierLabel}</span>
              <strong title="${esc(slotName)}">${esc(slotName)}</strong>
            </div>
            <div class="flow-slot-meta mono">
              <span>${esc(vendorTitleFor({ backend: slotBackend, company_id: member?.company_id ?? slot.company_id }))}</span>
              ${slotModel ? `<span>· ${esc(slotModel)}</span>` : ""}
              ${slotEffort ? `<span>(${esc(slotEffort)})</span>` : ""}
            </div>
            <div class="flow-slot-badges">
              <span class="badge">${esc(vf)}</span>
              ${member && isEconomyHint(member) ? `<span class="badge badge-free">$0 / ${words("轻量", "Low cost")}</span>` : ""}
              ${isHostSkipped ? `<span class="badge badge-dim">${label("sameHostSkipped")}</span>` : ""}
              ${skipReason === "duplicate_vendor_family" ? `<span class="badge badge-dim">${words("同厂商顺延", "Duplicate vendor")}</span>` : ""}
              ${skipReason === "ineligible" ? `<span class="badge badge-warn">${words("已停用", "Disabled")}</span>` : ""}
              ${slotDisabledBad ? `<span class="badge badge-warn">⚠ ${label("disabled")}</span>` : ""}
              ${execRoleBad ? `<span class="badge badge-warn">⚠ ${words("非实现席", "Not writer")}</span>` : ""}
              ${reviewRoleBad ? `<span class="badge badge-warn">⚠ ${words("非正式审校席", "Not verifier")}</span>` : ""}
              ${reviewRoBad ? `<span class="badge badge-warn">⚠ ${words("非严格只读", "No RO lock")}</span>` : ""}
              ${reviewSameVendor ? `<span class="badge badge-warn">⚠ ${words("同执行厂商", "Same vendor")}</span>` : ""}
            </div>
          </div>
          ${renderSlotControls(station, idx, slots.length)}
        </div>`;
      })
      .join("");
  };

  const filteredRoster = roster.filter((member) => {
    const hay = `${member.name} ${member.title} ${member.backend} ${member.model} ${member.bio ?? ""} ${agyCompanies.get(member.company_id ?? "")?.name ?? ""}`;
    if (!matches(hay)) return false;
    if (filter === "all") return true;
    if (filter === "readonly") return isMemberStrictReadonly(member);
    return member.capability === filter;
  });

  const modeLabels: Array<{ id: TeamFlowMode; key: string }> = [
    { id: "economy", key: "flowEconomy" },
    { id: "balanced", key: "flowBalanced" },
    { id: "rigorous", key: "flowRigorous" },
  ];

  return `<div class="tab-scroll-pane staff-gallery-pane team-flow-page">
    ${renderNativeOverview(snap)}
    <section class="panel-card team-flow-header" aria-label="${label("staffGallery")}">
      <div class="team-flow-title-row">
        <div>
          <h2 class="section-title">${label("staffGallery")}</h2>
          ${sectionNav}
          <small class="muted">${words("拖拽或点击下方 3D 工牌加入各站主备；跨端共享人才库，审校硬门禁永不降级。", "Drag or assign 3D badges into each stage; shared across hosts with non-bypassable review gates.")}</small>
        </div>
        <div class="team-flow-mode-group" role="group" aria-label="${words("调度策略模式", "Routing mode")}">
          ${modeLabels
            .map(
              (m) => `<button type="button" class="filter-pill ${activeMode === m.id ? "active" : ""}" data-action="flow-set-mode" data-mode="${m.id}" aria-pressed="${activeMode === m.id}" ${saving ? "disabled" : ""}>${label(m.key)}</button>`,
            )
            .join("")}
        </div>
      </div>
      <div class="team-flow-actions-row">
        <label class="flow-enable-switch">
          <span class="switch"><input type="checkbox" role="switch" data-action="flow-toggle-enabled" ${teamFlow.enabled ? "checked" : ""} ${saving ? "disabled" : ""}><span class="switch-track"></span></span>
          <span>${label("teamFlowRouting")}</span>
        </label>
        <div class="pill-row">
          <button type="button" class="btn btn-sm-pad btn-primary" data-action="open-staff-recruit">+ ${label("recruitStaff")}</button>
          <button type="button" class="btn btn-sm-pad" data-action="open-advanced-rules">${label("advancedRules")}</button>
          <button type="button" class="btn btn-sm-pad" data-action="flow-reset" ${saving ? "disabled" : ""}>${label("resetFlow")}</button>
          <button type="button" class="btn btn-sm-pad" data-action="reset-staff-roster" title="${label("resetRoster")}">${label("resetRoster")}</button>
        </div>
      </div>
    </section>

    <section class="team-flow-canvas" aria-label="${label("staffGallery")}">
      <article class="panel-card flow-station flow-station-council ${modeCfg.council_enabled ? "" : "is-station-off"}" data-flow-station="council">
        <header class="flow-station-head">
          <div class="flow-station-title">
            <strong>${label("stationCouncil")}</strong>
            <button type="button" role="switch" aria-checked="${modeCfg.council_enabled}" class="company-toggle flow-station-toggle" data-action="flow-toggle-council" ${saving ? "disabled" : ""}><i></i><span>${modeCfg.council_enabled ? "ON" : "OFF"}</span></button>
          </div>
          <div class="flow-council-modes">
            <button type="button" class="filter-pill ${modeCfg.council_mode === "host_plus_one" ? "active" : ""}" data-action="flow-set-council-mode" data-council-mode="host_plus_one" aria-pressed="${modeCfg.council_mode === "host_plus_one"}" ${saving ? "disabled" : ""}>${label("hostPlusOne")}</button>
            <button type="button" class="filter-pill ${modeCfg.council_mode === "dual_external" ? "active" : ""}" data-action="flow-set-council-mode" data-council-mode="dual_external" aria-pressed="${modeCfg.council_mode === "dual_external"}" ${saving ? "disabled" : ""}>${label("dualExternal")}</button>
          </div>
        </header>
        <div class="flow-council-pair">
          ${councilLeftHtml}
          ${councilRightHtml ? `<span class="flow-pair-vs" aria-hidden="true">⇄</span>${councilRightHtml}` : ""}
        </div>
        <div class="flow-slot-list">${renderSlotList("council", modeCfg.council_pool)}</div>
        <footer class="flow-drop-hint">+ ${words("拖入或点击下方「① 定案」扩充候选池", "Drop card or click ① Council below")}</footer>
      </article>

      <div class="flow-connector" aria-hidden="true"><span>→</span></div>

      <article class="panel-card flow-station flow-station-execute" data-flow-station="execute">
        <header class="flow-station-head">
          <div class="flow-station-title">
            <strong>${label("stationExecute")}</strong>
            <span class="badge">${modeCfg.execute_slots.length} ${words("席位", "slots")}</span>
          </div>
          <small class="muted">${words("按首选 → 替补顺位执行", "Primary → fallback order")}</small>
        </header>
        <div class="flow-slot-list">${renderSlotList("execute", modeCfg.execute_slots)}</div>
        <footer class="flow-drop-hint">+ ${words("拖入或点击下方「② 执行」加入梯队", "Drop card or click ② Execute below")}</footer>
      </article>

      <div class="flow-gate-bridge" role="status" title="${esc(gateDetailText)}">
        <span class="flow-gate-arrow" aria-hidden="true">→</span>
        <span class="badge ${crossVendorGateOk ? "badge-ok" : "badge-warn"} flow-gate-pill">${crossVendorGateOk ? label("crossVendorGateOk") : label("crossVendorGateWarn")}</span>
        <small class="muted flow-gate-sub">${esc(gateDetailText)}</small>
      </div>

      <article class="panel-card flow-station flow-station-review" data-flow-station="review">
        <header class="flow-station-head">
          <div class="flow-station-title">
            <strong>${label("stationReview")}</strong>
            <span class="badge badge-ok">${label("readOnlySkill")}</span>
          </div>
          <small class="muted">${words("强制异厂商 + 只读锁定", "Strict read-only + cross-vendor")}</small>
        </header>
        <div class="flow-slot-list">${renderSlotList("review", modeCfg.review_slots)}</div>
        <footer class="flow-drop-hint">+ ${words("拖入或点击下方「③ 审校」加入梯队", "Drop card or click ③ Review below")}</footer>
      </article>

      <div class="flow-connector" aria-hidden="true"><span>→</span></div>

      <div class="flow-terminal-gate panel-card" aria-label="${label("bossMergeGate")}">
        <strong>${label("bossMergeGate")}</strong>
        <span class="badge badge-ok">SHA-Pinned</span>
      </div>
    </section>

    <section class="panel-card staff-pool-section" aria-label="${label("staffPoolTitle")}">
      <div class="staff-toolbar-bar">
        <div class="staff-pool-head">
          <h3 class="section-title">${label("staffPoolTitle")}</h3>
          <span class="badge">${filteredRoster.length}/${roster.length}</span>
        </div>
        <div class="staff-search-wrap">
          <input class="input-sm staff-search" id="staff-search" autocomplete="off" aria-label="${label("staffSearch")}" placeholder="${label("staffSearch")}" value="${esc(query)}">
        </div>
        <div class="filter-pills">
          ${(["all", ...filterCapabilities, "readonly"] as const)
            .map(
              (id) =>
                `<button type="button" class="filter-pill" aria-pressed="${id === filter}" data-action="staff-filter" data-filter="${id}">${id === "all" ? label("all") : id === "readonly" ? label("readOnlySkill") : id === "enterprise" ? words("协同", "Enterprise") : label(capabilityLabels[id])}</button>`,
            )
            .join("")}
        </div>
      </div>

      <div class="staff-pedestal-grid" aria-label="${label("employees")}">
        ${
          filteredRoster
            .map((member) => {
              const performance = performanceByStaff.get(member.id);
              const strictOk = isStrictReadonlyBackend(member.backend);
              const effRole = effectiveRoleOf(member);
              const formalReviewReady = isMemberFormalReviewEligible(member);
              const researchReadonlyReady = isMemberStrictReadonly(member) && !formalReviewReady;
              const canAssignExec = isMemberExecuteEligible(member);
              const canAssignReview = member.enabled && isFormalReviewerRole(effRole);
              const spend = member.backend === "agy" && snap.agy_company_usage
                ? snap.agy_company_usage.find((item) => item.key === (member.company_id ?? "agy")) : usageByBackend.get(member.backend);
              const vendorTitle = vendorTitleFor(member);
              const modelText = effectiveModelOf(member);
              return `<article class="staff-pedestal-card ${member.enabled ? "" : "is-staff-disabled"}" style="--company:${brand(member.backend)}" draggable="${member.enabled ? "true" : "false"}" data-staff-id="${esc(member.id)}">
                <div class="staff-pedestal-head">
                  <div class="staff-title-row">
                    <div class="staff-name-with-grip">
                      <span class="staff-drag-grip" aria-hidden="true" title="${words("拖拽到上方任意环节", "Drag to a stage above")}">⋮⋮</span>
                      <div>
                        <strong title="${esc(member.title)}">${esc(member.name)}</strong>
                        <div class="staff-role-subtitle">${esc(member.title)}</div>
                      </div>
                    </div>
                    <button type="button" class="btn btn-sm-pad staff-edit-btn" data-action="edit-staff-member" data-staff-id="${esc(member.id)}">${label("editProfile")}</button>
                  </div>
                  <div class="pill-row">
                    <span class="badge staff-vendor-chip"><i class="company-dot" style="--company:${brand(member.backend)}"></i>${esc(vendorTitle)}</span>
                    ${formalReviewReady
                      ? `<span class="badge badge-ok">${label("readonlyEligible")}</span>`
                      : researchReadonlyReady
                        ? `<span class="badge">${words("只读 · 调研席", "Read-only · research")}</span>`
                        : `<span class="badge">${label("writeOrAuxOnly")}</span>`}
                    ${!member.enabled ? `<span class="badge">${label("disabled")}</span>` : ""}
                    ${(!strictOk || member.backend === "opencode") && ["verifier", "researcher"].includes(effRole) ? `<span class="badge badge-warn">⚠ ${label("noReadonlyLock")}</span>` : ""}
                  </div>
                </div>
                <div class="staff-showcase">
                  <div class="staff-dome" aria-hidden="true"></div>
                  <div class="staff-rings" aria-hidden="true"><span></span><span></span></div>
                  <div class="staff-figurine">${renderEmployeeAvatarSvg({ backend: member.backend, avatar: member.avatar, model: member.model, name: member.name, role: member.role, size: 80, animated })}</div>
                </div>
                <div class="staff-pedestal-foot">
                  ${member.bio ? `<p class="staff-card-bio">${esc(member.bio)}</p>` : ""}
                  <div class="pill-row">
                    <span class="badge">${esc(effRole)}</span>
                    ${member.effort ? `<span class="badge">${esc(member.effort)}</span>` : ""}
                    ${isEconomyHint(member) ? `<span class="badge badge-free">$0 / ${words("经济", "Economy")}</span>` : ""}
                    ${spend?.priced_turns ? `<span class="badge badge-ok" title="${words("供应商/公司总成本（非该员工）", "Provider/company total cost (not this employee)")}">${esc(usd(spend.known_cost_usd))}</span>` : ""}
                  </div>
                  <small class="mono muted">${esc(modelText)}</small>
                  <small class="muted" title="${words("本服务中的已绑定员工执行记录，不是任务验收率", "Attributed turns in this service; not task acceptance rate")}">
                    ${performance ? words(
                      `派遣 ${performance.assignments} · 完成轮次 ${performance.completed_turns} · 失败 ${performance.failed_turns}`,
                      `${performance.assignments} seats · ${performance.completed_turns} completed turns · ${performance.failed_turns} failed`,
                    ) : words("暂无已归属的执行记录", "No attributed execution records")}
                  </small>
                  <div class="staff-quick-assign">
                    <button type="button" class="btn-mini-pill" data-action="flow-assign-staff" data-station="council" data-staff-id="${esc(member.id)}" ${!member.enabled || saving ? "disabled" : ""}>+ ① ${words("定案", "Council")}</button>
                    <button type="button" class="btn-mini-pill" data-action="flow-assign-staff" data-station="execute" data-staff-id="${esc(member.id)}" ${!canAssignExec || saving ? "disabled" : ""} title="${esc(!canAssignExec && member.enabled ? words("仅 author/worker 角色可加入研发执行", "Only author/worker role can be assigned to Execute") : words("加入 ② 研发执行", "Add to ② Execute"))}">+ ② ${words("执行", "Exec")}</button>
                    <button type="button" class="btn-mini-pill" data-action="flow-assign-staff" data-station="review" data-staff-id="${esc(member.id)}" ${!canAssignReview || saving ? "disabled" : ""} title="${esc(!canAssignReview && member.enabled ? words("仅 verifier 角色可加入正式审校", "Only verifier role can be assigned to formal Review") : words("加入 ③ 独立审校", "Add to ③ Review"))}">+ ③ ${words("审校", "Review")}</button>
                  </div>
                </div>
              </article>`;
            })
            .join("") || `<div class="panel-card staff-empty-card"><p class="muted">${label("noRecords")}</p><button type="button" class="btn btn-sm-pad btn-primary" data-action="open-staff-recruit">+ ${label("recruitStaff")}</button></div>`
        }
      </div>
    </section>

    <div class="campus-dock-float">${renderCampusLensDock("staff")}</div>
  </div>`;
}

export interface TeamCardRenderOptions {
  busy?: boolean;
  currentTeam?: string | null;
  density?: "gallery" | "list" | "rail";
  intent?: "browse" | "attach";
}

function signalTagText(tag: BoardMessage["tag"]): string {
  switch (tag) {
    case "done": return t("done");
    case "review_pass": return t("reviewPassed");
    case "review_fail": return t("reviewFailed");
    case "blocked":
    case "stall": return t("risk");
    case "brief": return words("任务指派", "Brief");
    default: return words("状态更新", "Update");
  }
}

export function renderTeamCards(teams: TeamSummary[], options: TeamCardRenderOptions = {}): string {
  const density = options.density ?? "gallery";
  const intent = options.intent ?? "attach";
  const repoLabels = formatShortRepoLabels(teams.map(({ team }) => team.repo_root));
  const lang = getLanguage();
  return (
    teams
      .map(
        ({
          team,
          waves,
          wave_count,
          bound_conversations,
          is_bound_to_current,
          latest_blackboard,
          worker_count,
          backends,
          total_tokens,
          known_cost_usd,
          priced_turns,
        }) => {
          const preferredWave = pickDefaultReviewWave(waves.map((w) => ({
            ...w,
            is_workflow: w.auto_created_by_workflow === 1,
          })));
          const latest = preferredWave ?? waves.find((wave) => wave.id === team.active_swarm_id) ?? waves[0];
          const active = waves.find((wave) => wave.id === team.active_swarm_id) ?? latest;
          const liveActive = waves.find((wave) => wave.id === team.active_swarm_id && wave.status === "active")
            ?? waves.find((wave) => wave.status === "active") ?? null;
          const current = is_bound_to_current || options.currentTeam === team.id;
          const target = (wave: typeof latest) => `data-team-id="${esc(team.id)}"${wave ? ` data-swarm-id="${esc(wave.id)}"` : ""}`;
          const disabled = options.busy ? "disabled" : "";
          const shortRepo = repoLabels.get(team.repo_root) ?? team.repo_root;
          const latestSignal = getLatestBlackboardSignal(latest_blackboard);
          const signalTone = latestSignal ? blackboardTagTone(latestSignal.tag) : null;
          const statusLabel = team.status === "active" ? t("archiveTeamEnabled") : t(team.status);
          const statusClass = team.status === "paused" ? "status-warn" : "status-idle";
          const attachBtn = !current && (intent === "attach" || density !== "rail")
            ? `<button type="button" class="btn btn-sm-pad ${intent === "attach" ? "btn-primary" : ""}" data-action="attach-team" ${target(active)} ${disabled}>${esc(t("attachShort"))}</button>`
            : "";

          return `<article class="project-history-card is-${density} ${current ? "is-current-card" : ""}">
      <div class="archive-card-head">
        <div class="archive-card-title-col">
          <div class="archive-chip-row">
            <span class="archive-repo-chip mono" title="${esc(team.repo_root)}">${esc(shortRepo)}</span>
            ${current ? `<span class="archive-current-chip">${esc(t("archiveThisChat"))}</span>` : ""}
          </div>
          <h3 title="${esc(team.name)}">${esc(team.name)}</h3>
        </div>
        <span class="status-badge ${statusClass}">${esc(statusLabel)}</span>
      </div>
      ${team.goal && density !== "rail" ? `<p class="archive-goal-line muted">${esc(team.goal)}</p>` : ""}
      <div class="project-history-stats">
        <span>${esc(t("archiveMembersCount"))} ${esc(worker_count)}</span>
        <span>${esc(wave_count)} ${words("轮", "waves")}</span>
        ${bound_conversations > 0 ? `<span>${esc(bound_conversations)} ${words("个会话关联", "linked chats")}</span>` : ""}
        <span>CLI ${esc(priced_turns ? usd(known_cost_usd) : `${compact(total_tokens)} tok`)}</span>
      </div>
      ${
        backends.length
          ? `<div class="pill-row">${backends.slice(0, 3).map((backend) => `<span class="badge"><i class="company-dot" style="--company:${brand(backend)}"></i>${esc(backend)}</span>`).join("")}${backends.length > 3 ? `<span class="badge">+${esc(backends.length - 3)}</span>` : ""}</div>`
          : ""
      }
      ${
        density !== "rail"
          ? latestSignal
            ? `<p class="team-note note-${signalTone}">#${esc(latestSignal.seq)} · ${esc(signalTagText(latestSignal.tag))}</p>`
            : `<p class="team-note is-empty muted">${esc(t("archiveNoSignal"))}</p>`
          : ""
      }
      <footer class="archive-card-foot">
        <time class="muted" title="${esc(new Date(team.updated_at).toLocaleString(lang))}">${esc(formatRelativeTime(team.updated_at, lang))}</time>
        <div class="pill-row">
          ${latest ? `<button type="button" class="btn btn-sm-pad" data-action="open-history-swarm" ${target(latest)}>${esc(t("archiveReviewWave"))}</button>` : ""}
          ${intent === "browse" && liveActive ? renderEnterWorkbenchButton(liveActive.id, team.id, Boolean(options.busy), "") : ""}
          ${attachBtn}
        </div>
      </footer>
    </article>`;
        },
      )
      .join("") || `<p class="muted">${label("noRecords")}</p>`
  );
}

function renderEnterWorkbenchButton(
  swarmId: string,
  teamId: string | null | undefined,
  busy = false,
  suffix = " ›",
): string {
  return `<button type="button" class="btn btn-sm-pad btn-primary" data-action="enter-workbench" data-swarm-id="${esc(swarmId)}"${teamId ? ` data-team-id="${esc(teamId)}"` : ""}${busy ? " disabled" : ""}>${words("进入实时工作台", "Enter live workbench")}${suffix}</button>`;
}

function renderArchiveWaveActions(
  wave: ConversationWaveSummary,
  opts: { busy: boolean; reviewPrimaryWhenInactive?: boolean },
): string {
  const isActive = wave.swarm.status === "active";
  const reviewCls = isActive || !opts.reviewPrimaryWhenInactive ? "btn btn-sm-pad" : "btn btn-sm-pad btn-primary";
  return `<button type="button" class="${reviewCls}" data-action="open-history-swarm" data-swarm-id="${esc(wave.swarm.id)}" ${wave.team_id ? `data-team-id="${esc(wave.team_id)}"` : ""}>${esc(t("archiveReviewWave"))} ›</button>${isActive ? renderEnterWorkbenchButton(wave.swarm.id, wave.team_id, opts.busy) : ""}`;
}

export interface ArchiveViewState {
  query: string;
  repoFilter: string;
  sort: ArchiveSortKey;
  viewMode: "cards" | "list";
  selectedConvId: string | null;
  unassignedOpen: boolean;
  renamingConvId: string | null;
  busy: boolean;
  canSendMessage: boolean;
  canBackToSession: boolean;
  currentConversationId: string | null;
  currentTeamId: string | null;
}

function sessionDisplayTitle(session: ConversationArchiveSummary): {
  text: string;
  isFallback: boolean;
  isWaveFallback: boolean;
} {
  if (session.title && session.title.trim()) {
    return { text: session.title.trim(), isFallback: false, isWaveFallback: false };
  }
  const preferredWave = pickDefaultReviewWave(session.waves) ?? session.waves[0];
  if (preferredWave?.swarm.title?.trim()) {
    return { text: preferredWave.swarm.title.trim(), isFallback: false, isWaveFallback: true };
  }
  const shortId = session.conversation_id.slice(0, 8);
  return { text: `${t("archiveUnnamed")} · ${shortId}`, isFallback: true, isWaveFallback: false };
}

function emptyBreakdown(summary: {
  total_tokens: number;
  known_cost_usd: number;
  priced_turns: number;
  unpriced_turns: number;
}): UsageBreakdownSummary {
  return {
    turns: summary.priced_turns + summary.unpriced_turns,
    tool_calls_count: 0,
    duration_ms: 0,
    avg_output_tps: null,
    total_tokens: summary.total_tokens,
    uncached_input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    total_input_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    cache_hit_rate: null,
    known_cost_usd: summary.known_cost_usd,
    estimated_cost_usd: 0,
    priced_turns: summary.priced_turns,
    unpriced_turns: summary.unpriced_turns,
    exact_turns: 0,
    hook_turns: 0,
    estimated_turns: 0,
    by_backend: [],
  };
}

function fmtTokExact(n: number): string {
  return `${new Intl.NumberFormat(getLanguage()).format(Math.round(n))} tok`;
}

function fmtDurationHuman(ms: number): string {
  if (!ms || ms <= 0) return "—";
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return getLanguage() === "en" ? `${hrs}h ${remMins}m` : `${hrs} 小时 ${remMins} 分`;
  }
  if (mins > 0) {
    return getLanguage() === "en" ? `${mins}m ${secs}s` : `${mins} 分 ${secs} 秒`;
  }
  return getLanguage() === "en" ? `${secs}s` : `${secs} 秒`;
}

function fmtSpendText(u: UsageBreakdownSummary): { text: string; isEstimated: boolean; title: string } {
  const hasKnown = u.priced_turns > 0 && u.known_cost_usd > 0;
  const hasEst = u.unpriced_turns > 0 && u.estimated_cost_usd > 0;
  if (hasKnown && hasEst) {
    return {
      text: `${usd(u.known_cost_usd)} + ≈${usd(u.estimated_cost_usd)}`,
      isEstimated: true,
      title: words("已知账单 + 订阅参考估算（按公开 API 费率）", "Known bill + reference API estimate"),
    };
  }
  if (u.priced_turns > 0) {
    return {
      text: usd(u.known_cost_usd),
      isEstimated: false,
      title: words("CLI 实报账单", "Reported CLI spend"),
    };
  }
  if (hasEst) {
    return {
      text: `≈${usd(u.estimated_cost_usd)}`,
      isEstimated: true,
      title: words("订阅制未计价轮次，按公开 API 参考费率估算", "Estimated from public API reference rates"),
    };
  }
  return { text: "—", isEstimated: false, title: "" };
}

function renderArchiveSignalLine(signal: { seq: number; tag: BoardMessage["tag"] } | null): string {
  if (!signal) return `<div class="team-note is-empty muted">${esc(t("archiveNoSignal"))}</div>`;
  const tone = blackboardTagTone(signal.tag);
  return `<div class="team-note note-${tone}">#${esc(signal.seq)} · ${esc(signalTagText(signal.tag))}</div>`;
}

function archiveTokens(cli: string, native?: import("../shared/native.js").NativeTotals): string {
  if (!native) return esc(cli);
  const value = native.known_tokens == null ? words("未知", "unknown") : `${esc(compact(native.known_tokens))} tok`;
  const missing = native.known_tokens != null && native.unknown_exec_count ? ` · ${native.unknown_exec_count} ${words("项未知", "unknown")}` : "";
  const partial = native.known_tokens != null && native.exact_exec_count < native.executions - native.unknown_exec_count;
  return `CLI ${esc(cli)} · ${words("原生", "Native")} ${value}${partial ? words("（部分）", " (partial)") : ""}${missing}`;
}

function renderConversationCards(
  sessions: readonly ConversationArchiveSummary[],
  repoLabels: Map<string, string>,
  viewMode: "cards" | "list",
): string {
  const lang = getLanguage();
  if (viewMode === "list") {
    return `<div class="archive-list-table">
      <div class="archive-list-head">
        <span>${words("主会话窗口", "Session")}</span>
        <span>${words("仓库", "Repo")}</span>
        <span>${words("调用", "Calls")}</span>
        <span>${words("最新信号", "Signal")}</span>
        <span>${words("Token / 缓存 / 费用", "Tokens / Cache / Spend")}</span>
        <span>${words("最近活动", "Updated")}</span>
        <span></span>
      </div>
      ${sessions.map((s) => {
        const titleInfo = sessionDisplayTitle(s);
        const u = s.usage ?? emptyBreakdown(s);
        const primaryRepo = s.primary_repo_root;
        const shortRepo = primaryRepo ? repoLabels.get(primaryRepo) ?? primaryRepo : "—";
        const extraRepos = s.repo_roots.length > 1 ? ` +${s.repo_roots.length - 1}` : "";
        const spendInfo = fmtSpendText(u);
        const hitStr = u.cache_hit_rate !== null ? ` · ${Math.round(u.cache_hit_rate * 100)}%` : "";
        const spendDisplay = spendInfo.text !== "—" ? `${compact(u.total_tokens)}${hitStr} · ${spendInfo.text}` : `${compact(u.total_tokens)} tok${hitStr}`;
        const tone = s.latest_signal ? blackboardTagTone(s.latest_signal.tag) : null;
        return `<article class="archive-list-row ${s.is_current ? "is-current-card" : ""}" data-open-conv="${esc(s.conversation_id)}">
          <div class="archive-list-title">
            <strong class="${titleInfo.isFallback ? "is-unnamed" : ""}" title="${esc(s.conversation_id)}">${esc(titleInfo.text)}</strong>
            ${s.is_current ? `<span class="archive-current-chip">${esc(t("archiveThisWindow"))}</span>` : ""}
            ${titleInfo.isWaveFallback ? `<span class="badge">${esc(t("archiveFromWave"))}</span>` : ""}
          </div>
          <span class="archive-repo-chip mono" title="${esc(s.repo_roots.join(", "))}">${esc(shortRepo)}${esc(extraRepos)}</span>
          <span class="muted">${esc(s.wave_count)} ${esc(t("archiveWavesCount"))}</span>
          <span class="archive-list-signal ${tone ? `tone-${tone}` : "muted"}">${s.latest_signal ? `#${esc(s.latest_signal.seq)} · ${esc(signalTagText(s.latest_signal.tag))}` : esc(t("archiveNoSignal"))}</span>
          <span class="mono muted" title="${esc(spendInfo.title)}">${archiveTokens(spendDisplay, s.native_totals)}</span>
          <time class="muted" title="${esc(new Date(s.last_activity_at).toLocaleString(lang))}">${esc(formatRelativeTime(s.last_activity_at, lang))}</time>
          <span class="archive-list-cta">
            <button type="button" class="btn btn-sm-pad" data-action="open-archive-session" data-conv-id="${esc(s.conversation_id)}">${esc(t("archiveOpen"))} ›</button>
          </span>
        </article>`;
      }).join("")}
    </div>`;
  }

  return `<div class="project-history-grid archive-session-grid">
    ${sessions.map((s) => {
      const titleInfo = sessionDisplayTitle(s);
      const u = s.usage ?? emptyBreakdown(s);
      const primaryRepo = s.primary_repo_root;
      const shortRepo = primaryRepo ? repoLabels.get(primaryRepo) ?? primaryRepo : null;
      const extraRepos = s.repo_roots.length > 1 ? ` +${s.repo_roots.length - 1}` : "";
      const latestWave = pickDefaultReviewWave(s.waves) ?? s.waves[0] ?? null;
      const spendInfo = fmtSpendText(u);
      const hitPct = u.cache_hit_rate !== null ? Math.round(u.cache_hit_rate * 100) : null;
      return `<article class="project-history-card archive-session-card ${s.is_current ? "is-current-card" : ""}">
        <div class="archive-card-head">
          <div class="archive-card-title-col">
            <div class="archive-chip-row">
              ${shortRepo ? `<span class="archive-repo-chip mono" title="${esc(s.repo_roots.join(", "))}">${esc(shortRepo)}${esc(extraRepos)}</span>` : ""}
              ${s.is_current ? `<span class="archive-current-chip">${esc(t("archiveThisWindow"))}</span>` : ""}
              ${titleInfo.isWaveFallback ? `<span class="badge">${esc(t("archiveFromWave"))}</span>` : ""}
            </div>
            <h3 class="${titleInfo.isFallback ? "is-unnamed" : ""}" title="${esc(titleInfo.text)} (${esc(s.conversation_id)})">${esc(titleInfo.text)}</h3>
          </div>
          <span class="badge mono archive-id-pill" title="${esc(s.conversation_id)}">${esc(s.conversation_id.slice(0, 8))}</span>
        </div>
        <p class="archive-goal-line muted">${latestWave && !titleInfo.isWaveFallback ? esc(latestWave.swarm.title) : latestWave ? esc(`${words("最近调用", "Latest call")}: ${latestWave.swarm.title}`) : esc(words("已关联团队，尚无波次", "Linked team, no waves yet"))}</p>
        <div class="project-history-stats">
          <span>${esc(s.wave_count)} ${esc(t("archiveWavesCount"))}</span>
          ${s.worker_count > 0 ? `<span>${esc(t("archiveMembersCount"))} ${esc(s.worker_count)}</span>` : ""}
          <span>${archiveTokens(`${compact(u.total_tokens)} tok`, s.native_totals)}</span>
          ${hitPct !== null ? `<span class="archive-hit-chip">${esc(t("archiveCacheHit"))} ${esc(hitPct)}%</span>` : ""}
          ${u.duration_ms > 0 ? `<span>${esc(fmtDurationHuman(u.duration_ms))}</span>` : ""}
          ${spendInfo.text !== "—" ? `<span class="${spendInfo.isEstimated ? "archive-est-chip" : ""}" title="${esc(spendInfo.title)}">${esc(spendInfo.text)}</span>` : ""}
        </div>
        <div class="pill-row">
          ${s.backends.slice(0, 3).map((b) => `<span class="badge"><i class="company-dot" style="--company:${brand(b)}"></i>${esc(b)}</span>`).join("")}
          ${s.backends.length > 3 ? `<span class="badge">+${esc(s.backends.length - 3)}</span>` : ""}
        </div>
        ${renderArchiveSignalLine(s.latest_signal)}
        <footer class="archive-card-foot">
          <time class="muted" title="${esc(new Date(s.last_activity_at).toLocaleString(lang))}">${esc(formatRelativeTime(s.last_activity_at, lang))}</time>
          <div class="pill-row">
            <button type="button" class="btn btn-sm-pad btn-primary" data-action="open-archive-session" data-conv-id="${esc(s.conversation_id)}">${esc(t("archiveOpen"))} ›</button>
          </div>
        </footer>
      </article>`;
    }).join("")}
  </div>`;
}

function renderSessionTelemetryPanel(u: UsageBreakdownSummary): string {
  const hitPct = u.cache_hit_rate !== null ? Math.round(u.cache_hit_rate * 100) : null;
  const spendInfo = fmtSpendText(u);
  const accuracyParts = [
    u.exact_turns > 0 ? `${words("精确", "Exact")} ${u.exact_turns}` : "",
    u.hook_turns > 0 ? `Hook ${u.hook_turns}` : "",
    u.estimated_turns > 0 ? `${words("估算", "Est.")} ${u.estimated_turns}` : "",
  ].filter(Boolean);

  const backendRowsHtml = u.by_backend
    .map((b) => {
      const bHit = b.cache_hit_rate !== null ? ` · ${Math.round(b.cache_hit_rate * 100)}% ${words("缓存", "hit")}` : "";
      const bCost =
        b.priced_turns > 0 && b.known_cost_usd > 0
          ? usd(b.known_cost_usd)
          : b.unpriced_turns > 0 && b.estimated_cost_usd > 0
            ? `≈${usd(b.estimated_cost_usd)}`
            : b.priced_turns > 0
              ? "$0.00"
              : "—";
      return `<div class="telemetry-backend-row">
        <span class="telemetry-backend-name">
          <i class="company-dot" style="--company:${brand(b.backend)}"></i>
          <span>${esc(b.backend)}${b.model ? ` · ${esc(b.model)}` : ""}</span>
        </span>
        <span class="telemetry-backend-tokens">${esc(compact(b.uncached_input_tokens))} ${words("新入", "in")} / ${esc(compact(b.cache_read_tokens))} ${words("缓读", "cached")} / ${esc(compact(b.output_tokens))} ${words("出", "out")}${esc(bHit)}</span>
        <span class="telemetry-backend-cost">${esc(bCost)}</span>
      </div>`;
    })
    .join("");

  return `<section class="archive-telemetry-grid" aria-label="${esc(t("archiveTokenUsage"))}">
    <article class="panel-card telemetry-card">
      <header class="telemetry-head">
        <h3>${esc(t("archiveTokenUsage"))}</h3>
        <strong class="telemetry-head-val">${esc(fmtTokExact(u.total_tokens))}</strong>
      </header>
      ${hitPct !== null ? `<div class="telemetry-cache-bar" title="${esc(t("archiveCacheHit"))} ${esc(hitPct)}%"><i style="width:${esc(Math.min(100, Math.max(2, hitPct)))}%"></i></div>` : ""}
      <div class="telemetry-kv-list">
        <div class="telemetry-kv-row"><span>${esc(t("archiveCacheHit"))}</span><strong>${hitPct !== null ? `${esc(hitPct)}%` : "—"}</strong></div>
        <div class="telemetry-kv-row"><span>${esc(t("archiveUncachedInput"))}</span><strong>${esc(fmtTokExact(u.uncached_input_tokens))}</strong></div>
        <div class="telemetry-kv-row"><span>${esc(t("archiveCacheRead"))}</span><strong>${esc(fmtTokExact(u.cache_read_tokens))}</strong></div>
        ${u.cache_write_tokens > 0 ? `<div class="telemetry-kv-row"><span>${esc(t("archiveCacheWrite"))}</span><strong>${esc(fmtTokExact(u.cache_write_tokens))}</strong></div>` : ""}
        <div class="telemetry-kv-row"><span>${esc(t("archiveOutputTokens"))}</span><strong>${esc(fmtTokExact(u.output_tokens))}</strong></div>
        ${u.reasoning_tokens > 0 ? `<div class="telemetry-kv-row"><span>${esc(t("archiveReasoningTokens"))}</span><strong>${esc(fmtTokExact(u.reasoning_tokens))}</strong></div>` : ""}
        <div class="telemetry-kv-row"><span>${esc(t("archiveKnownBill"))}</span><strong>${u.priced_turns > 0 ? esc(usd(u.known_cost_usd)) : "—"}</strong></div>
        ${u.estimated_cost_usd > 0 ? `<div class="telemetry-kv-row"><span>${esc(t("archiveEstBill"))}</span><strong class="archive-est-chip" style="padding:1px 6px;border-radius:6px;">≈ ${esc(usd(u.estimated_cost_usd))}</strong></div>` : ""}
      </div>
      <p class="telemetry-footnote">${esc(t("archiveEstFootnote"))}</p>
    </article>

    <article class="panel-card telemetry-card">
      <header class="telemetry-head">
        <h3>${esc(t("archiveExecStats"))}</h3>
        <strong class="telemetry-head-val">${esc(u.turns)} ${esc(t("turns"))} · ${esc(u.tool_calls_count)} ${words("次工具", "tools")}</strong>
      </header>
      <div class="telemetry-kv-list">
        <div class="telemetry-kv-row"><span>${esc(t("archiveExecDuration"))}</span><strong>${esc(fmtDurationHuman(u.duration_ms))}</strong></div>
        <div class="telemetry-kv-row"><span>${esc(t("archiveAvgTps"))}</span><strong>${u.avg_output_tps !== null ? `${esc(u.avg_output_tps)} tok/s` : "—"}</strong></div>
        <div class="telemetry-kv-row"><span>${words("汇总参考花费", "Total / est. spend")}</span><strong title="${esc(spendInfo.title)}">${esc(spendInfo.text)}</strong></div>
        ${accuracyParts.length ? `<div class="telemetry-kv-row"><span>${words("统计口径", "Accuracy")}</span><span>${esc(accuracyParts.join(" · "))}</span></div>` : ""}
      </div>
      ${backendRowsHtml ? `<div class="telemetry-backend-list">${backendRowsHtml}</div>` : `<p class="muted">${esc(t("noRecords"))}</p>`}
    </article>
  </section>`;
}

function renderSessionArchiveDetail(
  session: ConversationArchiveSummary,
  repoLabels: Map<string, string>,
  state: ArchiveViewState,
): string {
  const lang = getLanguage();
  const titleInfo = sessionDisplayTitle(session);
  const u = session.usage ?? emptyBreakdown(session);
  const isRenaming = state.renamingConvId === session.conversation_id;
  const disabled = state.busy ? "disabled" : "";
  const spendInfo = fmtSpendText(u);

  let jumpBarHtml = "";
  if (session.is_current && state.canBackToSession) {
    jumpBarHtml = `<div class="archive-jump-banner is-current">
      <div class="archive-jump-copy">
        <strong>${esc(t("archiveThisWindow"))}</strong>
        <span>${esc(t("archiveHostNoteCurrent"))}</span>
      </div>
      <div class="pill-row">
        <button type="button" class="btn btn-sm-pad btn-primary" data-action="back-session">${esc(t("archiveBackWorkbench"))}</button>
      </div>
    </div>`;
  } else if (state.canSendMessage) {
    jumpBarHtml = `<div class="archive-jump-banner is-aux">
      <div class="archive-jump-copy">
        <strong>${words("在原会话窗口中打开", "Jump to original window")}</strong>
        <span>${esc(t("archiveHostNoteAux"))}</span>
      </div>
      <div class="pill-row">
        <button type="button" class="btn btn-sm-pad btn-primary" data-action="insert-conv-link" data-conv-id="${esc(session.conversation_id)}" data-conv-title="${esc(titleInfo.text)}" ${disabled}>${esc(t("archiveInsertLink"))}</button>
        ${!titleInfo.isFallback ? `<button type="button" class="btn btn-sm-pad" data-action="copy-conv-title" data-conv-title="${esc(titleInfo.text)}">${esc(t("archiveCopyTitle"))}</button>` : ""}
        <button type="button" class="btn btn-sm-pad" data-action="copy-conv-id" data-conv-id="${esc(session.conversation_id)}">${esc(t("archiveCopyId"))}</button>
      </div>
    </div>`;
  } else {
    jumpBarHtml = `<div class="archive-jump-banner">
      <div class="archive-jump-copy">
        <strong>${words("定位原会话窗口", "Locate original session")}</strong>
        <span>${esc(t("archiveHostNoteGlobal"))}</span>
      </div>
      <div class="pill-row">
        ${!titleInfo.isFallback ? `<button type="button" class="btn btn-sm-pad btn-primary" data-action="copy-conv-title" data-conv-title="${esc(titleInfo.text)}">${esc(t("archiveCopyTitle"))}</button>` : ""}
        <button type="button" class="btn btn-sm-pad ${titleInfo.isFallback ? "btn-primary" : ""}" data-action="copy-conv-id" data-conv-id="${esc(session.conversation_id)}">${esc(t("archiveCopyId"))}</button>
      </div>
    </div>`;
  }

  const wavesHtml = session.waves.map((w: ConversationWaveSummary) => {
    const shortRepo = repoLabels.get(w.swarm.repo_root) ?? w.swarm.repo_root;
    const wu = w.usage ?? emptyBreakdown(w);
    const wSpendInfo = fmtSpendText(wu);
    const wHitPct = wu.cache_hit_rate !== null ? Math.round(wu.cache_hit_rate * 100) : null;
    const tone = w.latest_signal ? blackboardTagTone(w.latest_signal.tag) : null;
    const statusText = w.swarm.status === "done" ? t("done") : w.swarm.status === "archived" ? t("archived") : t("archiveTeamEnabled");
    return `<article class="archive-wave-row">
      <div class="archive-wave-main">
        <div class="archive-wave-head">
          <span class="archive-wave-idx mono">#${esc(w.swarm.wave_index ?? 1)}</span>
          ${w.is_workflow ? `<span class="badge">Workflow</span>` : ""}
          ${w.is_manual_assignment ? `<span class="badge">${words("手动归入", "Manual")}</span>` : ""}
          <span class="archive-repo-chip mono" title="${esc(w.swarm.repo_root)}">${esc(shortRepo)}</span>
          <strong>${esc(w.swarm.title)}</strong>
          <span class="status-badge ${w.swarm.status === "active" ? "status-ok" : "status-idle"}">${esc(statusText)}</span>
        </div>
        <div class="archive-wave-meta">
          ${w.worker_count > 0 ? `<span>${label("waveSeats")} ${esc(w.worker_count)}</span>` : ""}
          <span>${archiveTokens(`${compact(wu.total_tokens)} tok`, w.native_totals)}</span>
          ${wHitPct !== null ? `<span class="badge archive-hit-chip">${esc(t("archiveCacheHit"))} ${esc(wHitPct)}%</span>` : ""}
          ${wu.duration_ms > 0 ? `<span>${esc(fmtDurationHuman(wu.duration_ms))}</span>` : ""}
          ${wSpendInfo.text !== "—" ? `<span class="${wSpendInfo.isEstimated ? "archive-est-chip badge" : ""}" title="${esc(wSpendInfo.title)}">${esc(wSpendInfo.text)}</span>` : ""}
          ${w.backends.map((b) => `<span class="badge"><i class="company-dot" style="--company:${brand(b)}"></i>${esc(b)}</span>`).join("")}
          ${w.latest_signal ? `<span class="archive-wave-signal tone-${tone}">#${esc(w.latest_signal.seq)} · ${esc(signalTagText(w.latest_signal.tag))}</span>` : ""}
          <time class="muted" title="${esc(new Date(w.last_activity_at).toLocaleString(lang))}">${esc(formatRelativeTime(w.last_activity_at, lang))}</time>
        </div>
      </div>
      <div class="pill-row">
        ${w.is_manual_assignment ? `<button type="button" class="btn btn-sm-pad" data-action="unassign-wave-conv" data-swarm-id="${esc(w.swarm.id)}" ${disabled}>${esc(t("archiveUnassign"))}</button>` : ""}
        ${renderArchiveWaveActions(w, { busy: state.busy, reviewPrimaryWhenInactive: true })}
      </div>
    </article>`;
  }).join("") || `<p class="muted">${esc(t("noRecords"))}</p>`;

  const attachableTeamId = session.bound_team_id && session.bound_team_id !== state.currentTeamId ? session.bound_team_id : null;
  const attachableSwarmId = session.bound_swarm_id ?? pickDefaultReviewWave(session.waves)?.swarm.id ?? null;

  return `<div class="tab-scroll-pane directory-pane archive-detail-pane">
    <div class="archive-detail-topbar">
      <button type="button" class="btn btn-sm-pad" data-action="close-archive-session">${esc(t("archiveBackList"))}</button>
      <span class="mono muted archive-conv-id-chip" title="${esc(session.conversation_id)}">ID: ${esc(session.conversation_id)}</span>
    </div>

    <section class="panel-card archive-detail-hero">
      <div class="archive-detail-title-row">
        <div class="archive-detail-title-main">
          <div class="archive-chip-row">
            ${session.is_current ? `<span class="archive-current-chip">${esc(t("archiveThisWindow"))}</span>` : ""}
            ${titleInfo.isWaveFallback ? `<span class="badge">${esc(t("archiveFromWave"))}</span>` : ""}
            ${session.repo_roots.map((r) => `<span class="archive-repo-chip mono" title="${esc(r)}">${esc(repoLabels.get(r) ?? r)}</span>`).join("")}
          </div>
          ${
            isRenaming
              ? `<div class="archive-rename-form">
                  <input id="archive-rename-input" class="input-sm" value="${esc(session.custom_title ?? session.title ?? "")}" placeholder="${esc(t("archiveRenamePlaceholder"))}" ${disabled} />
                  <button type="button" class="btn btn-sm-pad btn-primary" data-action="save-rename-conv" data-conv-id="${esc(session.conversation_id)}" ${disabled}>${esc(t("archiveSave"))}</button>
                  <button type="button" class="btn btn-sm-pad" data-action="cancel-rename-conv" ${disabled}>${esc(t("cancel"))}</button>
                </div>`
              : `<div class="archive-title-display">
                  <h2>${esc(titleInfo.text)}</h2>
                  <button type="button" class="btn btn-sm-pad" data-action="start-rename-conv" data-conv-id="${esc(session.conversation_id)}" ${disabled}>${esc(t("archiveRename"))}</button>
                </div>`
          }
        </div>
        <div class="archive-detail-kpis">
          <div><strong>${esc(session.wave_count)}</strong><span>${esc(t("archiveWavesCount"))}</span></div>
          <div><strong>${esc(session.worker_count)}</strong><span>${esc(t("archiveMembersCount"))}</span></div>
          <div><strong title="${esc(spendInfo.title)}">${esc(spendInfo.text !== "—" ? spendInfo.text : compact(u.total_tokens))}</strong><span>${spendInfo.text !== "—" ? (spendInfo.isEstimated ? words("参考估算", "Est.") : "USD") : "Tokens"}</span></div>
        </div>
      </div>

      ${session.native_totals ? `<p class="muted">${archiveTokens(`${compact(u.total_tokens)} tok`, session.native_totals)}</p>` : ""}
      ${jumpBarHtml}
    </section>

    ${renderSessionTelemetryPanel(u)}

    <section class="panel-card archive-waves-panel">
      <header class="section-head">
        <h3>${words("该主会话关联的调用记录", "Calls & waves in this session")} (${esc(session.waves.length)})</h3>
        <span class="muted">${words("按最近活动倒序 · 点击只读回看可检视群聊、成员与 Diff", "Sorted by activity · Read-only review inspects board, workers & diff")}</span>
      </header>
      <div class="archive-wave-list">${wavesHtml}</div>
    </section>

    ${
      !session.is_current && attachableTeamId
        ? `<div class="panel-card archive-attach-foot">
            <span class="muted">${words("需要在当前正在浏览的窗口继续推进该团队？", "Want to continue this team inside your current window?")}</span>
            <button type="button" class="btn btn-sm-pad" data-action="attach-archive-team" data-team-id="${esc(attachableTeamId)}" ${attachableSwarmId ? `data-swarm-id="${esc(attachableSwarmId)}"` : ""} ${disabled}>${esc(t("archiveAttachCurrent"))}</button>
          </div>`
        : ""
    }
  </div>`;
}

export function renderGlobalHistory(snap: DashboardSnapshot, stateOrBusy: ArchiveViewState | boolean = false, currentTeam?: string | null): string {
  const archiveState: ArchiveViewState = typeof stateOrBusy === "boolean"
    ? {
        query: "",
        repoFilter: "all",
        sort: "recent",
        viewMode: "cards",
        selectedConvId: null,
        unassignedOpen: false,
        renamingConvId: null,
        busy: stateOrBusy,
        canSendMessage: false,
        canBackToSession: false,
        currentConversationId: snap.active_conversation_id ?? null,
        currentTeamId: currentTeam ?? null,
      }
    : stateOrBusy;

  const archives = snap.conversation_archives;
  const sessions = archives?.sessions ?? [];
  const unassigned = archives?.unassigned_waves ?? [];
  const allRepos = [...new Set([
    ...sessions.flatMap((s) => s.repo_roots),
    ...unassigned.map((w) => w.swarm.repo_root),
  ].filter(Boolean))];
  const repoLabels = formatShortRepoLabels(allRepos);

  if (archiveState.selectedConvId) {
    const picked = sessions.find((s) => s.conversation_id === archiveState.selectedConvId);
    if (picked) {
      return renderSessionArchiveDetail(picked, repoLabels, archiveState);
    }
  }

  // Fallback for tests or snapshots without conversation_archives populated
  if (!archives) {
    const teams = snap.teams ?? [];
    return `<div class="tab-scroll-pane directory-pane">
      <div class="section-head page-intro"><div><h2>${label("archiveTitle")}</h2><p class="muted">${label("archiveSubtitle")}</p></div><span class="badge">${esc(teams.length)}</span></div>
      <div class="project-history-grid">${renderTeamCards(teams, { busy: archiveState.busy, currentTeam: archiveState.currentTeamId, density: "gallery", intent: "browse" })}</div>
    </div>`;
  }

  const filteredSessions = filterAndSortConversationArchives(sessions, {
    query: archiveState.query,
    repo: archiveState.repoFilter,
    sort: archiveState.sort,
  });

  const totalPriced = sessions.some((s) => s.priced_turns > 0);
  const totalUsd = sessions.reduce((sum, s) => sum + (s.priced_turns > 0 ? s.known_cost_usd : 0), 0);
  const totalEstUsd = sessions.reduce((sum, s) => sum + (s.usage?.estimated_cost_usd ?? 0), 0);
  const hasFilters = Boolean(archiveState.query.trim()) || archiveState.repoFilter !== "all";
  const lang = getLanguage();

  const unassignedHtml = unassigned.length > 0
    ? `<section class="panel-card archive-unassigned-sec">
        <button type="button" class="archive-unassigned-toggle" data-action="toggle-archive-unassigned" aria-expanded="${archiveState.unassignedOpen}">
          <span>${archiveState.unassignedOpen ? "▾" : "▸"} ${esc(t("archiveUnassigned"))} · ${esc(unassigned.length)}</span>
          <small class="muted">${esc(t("archiveUnassignedHint"))}</small>
        </button>
        ${
          archiveState.unassignedOpen
            ? `<div class="archive-wave-list">
                ${unassigned.map((w) => {
                  const shortRepo = repoLabels.get(w.swarm.repo_root) ?? w.swarm.repo_root;
                  const wu = w.usage ?? emptyBreakdown(w);
                  const wSpend = fmtSpendText(wu);
                  const wHit = wu.cache_hit_rate !== null ? Math.round(wu.cache_hit_rate * 100) : null;
                  const assignSelect = sessions.length > 0
                    ? `<select class="select-sm archive-assign-select" data-action="assign-wave-conv" data-swarm-id="${esc(w.swarm.id)}" ${archiveState.busy ? "disabled" : ""}>
                        <option value="">${esc(t("archiveAssignTo"))}</option>
                        ${sessions.map((s) => `<option value="${esc(s.conversation_id)}">${esc(sessionDisplayTitle(s).text)}</option>`).join("")}
                      </select>`
                    : "";
                  return `<article class="archive-wave-row is-unassigned">
                    <div class="archive-wave-main">
                      <div class="archive-wave-head">
                        ${w.is_workflow ? `<span class="badge">Workflow</span>` : ""}
                        <span class="archive-repo-chip mono" title="${esc(w.swarm.repo_root)}">${esc(shortRepo)}</span>
                        <strong>${esc(w.swarm.title)}</strong>
                      </div>
                      <div class="archive-wave-meta">
                          ${w.worker_count > 0 ? `<span>${label("waveSeats")} ${esc(w.worker_count)}</span>` : ""}
                        <span>${archiveTokens(`${compact(wu.total_tokens)} tok`, w.native_totals)}</span>
                        ${wHit !== null ? `<span class="badge archive-hit-chip">${esc(t("archiveCacheHit"))} ${esc(wHit)}%</span>` : ""}
                        ${wSpend.text !== "—" ? `<span class="${wSpend.isEstimated ? "badge archive-est-chip" : ""}" title="${esc(wSpend.title)}">${esc(wSpend.text)}</span>` : ""}
                        <time class="muted" title="${esc(new Date(w.last_activity_at).toLocaleString(lang))}">${esc(formatRelativeTime(w.last_activity_at, lang))}</time>
                      </div>
                    </div>
                    <div class="pill-row">
                      ${assignSelect}
                      ${renderArchiveWaveActions(w, { busy: archiveState.busy })}
                    </div>
                  </article>`;
                }).join("")}
              </div>`
            : ""
        }
      </section>`
    : "";

  return `<div class="tab-scroll-pane directory-pane archive-directory-pane">
    <div class="section-head page-intro">
      <div>
        <h2>${label("archiveTitle")}</h2>
        <p class="muted">${label("archiveSubtitle")}</p>
      </div>
      <div class="campus-hud-chip">
        <span>${esc(sessions.length)} ${words("个主会话", "sessions")}</span>
        <span class="hud-sep">·</span>
        <span>${esc(allRepos.length)} ${words("个仓库", "repos")}</span>
        ${unassigned.length > 0 ? `<span class="hud-sep">·</span><span>${esc(unassigned.length)} ${words("条未归属", "unassigned")}</span>` : ""}
        ${totalPriced ? `<span class="hud-sep">·</span><span class="hud-ok">${esc(usd(totalUsd))}</span>` : ""}
        ${totalEstUsd > 0 ? `<span class="hud-sep">·</span><span title="${words("订阅制未计价参考估算", "Reference estimate")}">≈${esc(usd(totalEstUsd))}</span>` : ""}
      </div>
    </div>

    <div class="staff-toolbar-bar archive-toolbar">
      <div class="staff-search-wrap archive-search-wrap">
        <input class="input-sm staff-search" id="archive-search" autocomplete="off" aria-label="${label("archiveSearchPlaceholder")}" placeholder="${label("archiveSearchPlaceholder")}" value="${esc(archiveState.query)}">
      </div>
      <div class="archive-filter-controls">
        <select id="archive-repo-filter" class="select-sm" aria-label="${label("archiveAllRepos")}">
          <option value="all" ${archiveState.repoFilter === "all" ? "selected" : ""}>${label("archiveAllRepos")}</option>
          ${allRepos.map((r) => `<option value="${esc(r)}" ${archiveState.repoFilter === r ? "selected" : ""}>${esc(repoLabels.get(r) ?? r)}</option>`).join("")}
        </select>
        <select id="archive-sort" class="select-sm" aria-label="${words("排序", "Sort")}">
          <option value="recent" ${archiveState.sort === "recent" ? "selected" : ""}>${label("archiveSortRecent")}</option>
          <option value="name" ${archiveState.sort === "name" ? "selected" : ""}>${label("archiveSortName")}</option>
          <option value="waves" ${archiveState.sort === "waves" ? "selected" : ""}>${label("archiveSortWaves")}</option>
          <option value="cost" ${archiveState.sort === "cost" ? "selected" : ""}>${label("archiveSortCost")}</option>
        </select>
        <div class="segmented" role="group" aria-label="${words("视图切换", "View mode")}">
          <button type="button" data-action="set-archive-view" data-view="cards" aria-pressed="${archiveState.viewMode === "cards"}">${label("archiveCardsView")}</button>
          <button type="button" data-action="set-archive-view" data-view="list" aria-pressed="${archiveState.viewMode === "list"}">${label("archiveListView")}</button>
        </div>
      </div>
    </div>

    ${
      filteredSessions.length > 0
        ? renderConversationCards(filteredSessions, repoLabels, archiveState.viewMode)
        : hasFilters
          ? `<div class="panel-card archive-empty-state"><p class="muted">${label("archiveNoMatches")}</p><button type="button" class="btn btn-sm-pad" data-action="clear-archive-filters">${label("archiveClearFilters")}</button></div>`
          : `<div class="panel-card archive-empty-state"><p class="muted">${label("noRecords")}</p></div>`
    }

    ${unassignedHtml}
  </div>`;
}

export interface CustomAgentViewState {
  editorDraft?: CustomAgentEditorDraft | null;
  saving?: boolean;
}

export function renderGlobalPreferences(snap: DashboardSnapshot, busy: boolean, agents: CustomAgentViewState = {}): string {
  const prefs = getPreferences();
  const choices = (key: "language" | "theme", options: Array<[string, string]>) =>
    `<div role="group" aria-label="${label(key)}" class="segmented pref-${key}">${options.map(([id, text]) => `<button type="button" data-action="pref-${key}" data-value="${id}" aria-pressed="${prefs[key] === id}" ${busy ? "disabled" : ""}>${text}</button>`).join("")}</div>`;
  return `<div class="tab-scroll-pane directory-pane">
    <div class="page-intro"><h2>${label("settings")}</h2><p class="muted">${words("在本机保存并同步各工作台的显示偏好。", "Save display preferences across workbenches on this device.")}</p></div>
    <section class="panel-card settings-preferences"><h3 class="section-title">${label("interfaceLanguage")}</h3>
      <div class="preference-row"><span>${label("language")}</span>${choices("language", [["zh-CN", "简体中文"], ["en", "English"]])}</div>
      <div class="preference-row"><span>${label("theme")}</span>${choices("theme", [["system", label("system")], ["light", label("light")], ["dark", label("dark")]])}</div>
    </section>
    <section class="panel-card settings-preferences"><h3 class="section-title">${label("displaySettings")}</h3>
      ${([["showOfficeBanner", "officeBanner"], ["animatedAvatars", "animatedAvatars"], ["autoCollapseBannerNarrow", "narrowCollapse"]] as const).map(([key, text]) => `<label class="preference-row"><span>${label(text)}</span><span class="switch"><input type="checkbox" role="switch" data-preference="${key}" ${prefs[key] ? "checked" : ""} ${busy ? "disabled" : ""}><span class="switch-track"></span></span></label>`).join("")}
    </section>
    <section class="panel-card settings-preferences"><h3 class="section-title">${label("storageVersion")}</h3>
      <dl class="detail-kv"><div><dt>${words("插件版本", "Plugin version")}</dt><dd>${esc(snap.plugin_version ?? "—")}</dd></div><div><dt>Build</dt><dd>${esc(snap.ui_build_id ?? "—")}</dd></div><div><dt>${label("dataDirectory")}</dt><dd>${esc(snap.data_dir ?? "—")}</dd></div><div><dt>${words("配置路径", "Configuration path")}</dt><dd>${esc(snap.config_path ?? "—")}</dd></div></dl>
    </section>
    ${renderCustomAgentPanel(snap)}
  </div>
  ${renderCustomAgentEditorModal(agents.editorDraft ?? null)}`;
}

interface RuleViewState {
  policyEditScope: "global_ui" | "project" | "session";
  historyBrowsingMode: boolean;
  savingPolicy: boolean;
  newIdentityOpen: boolean;
  expandedIdentityId: string | null;
  savingBackends: ReadonlySet<RealBackendId>;
  savingAllConfigs: boolean;
  backendModels: Partial<Record<RealBackendId, BackendModelOption[]>>;
  modelsLoading: boolean;
  modelsLoaded: boolean;
  draft: (id: RealBackendId) => BackendDraftState;
  saved: (id: RealBackendId) => BackendConfigEntry;
  isDirty: (id: RealBackendId) => boolean;
}

export function renderGlobalRules(snap: DashboardSnapshot, state: RuleViewState): string {
  const healthMap = new Map(snap.backends.map((b) => [b.backend, b]));
  const isReadOnlyHistory = state.historyBrowsingMode;
  const policy = snap.dispatch_policy ?? null;

  const hasProject = Boolean(snap.swarm?.repo_root || policy?.layers.some((l) => l.layer === "project" && l.path));
  const hasSession = Boolean(snap.swarm?.id);
  let activeScope = state.policyEditScope;
  if (activeScope === "project" && !hasProject) activeScope = "global_ui";
  if (activeScope === "session" && !hasSession) activeScope = "global_ui";

  const scopeLabel =
    activeScope === "global_ui" ? "主配置 (L2)" : activeScope === "project" ? "项目级 (L3)" : "会话级 (L4)";

  const layerStatusMap = new Map((policy?.layers ?? []).map((l) => [l.layer, l]));
  const activeLayerRaw = layerStatusMap.get(activeScope)?.raw ?? null;
  const canResetActiveScope =
    !isReadOnlyHistory &&
    !state.savingPolicy &&
    (layerStatusMap.get(activeScope)?.override_count ?? 0) > 0;

  const terraceSlabs = [
    ...(policy?.layers ?? []),
    { layer: "worker_explicit" as const, weight: 500, label: words("员工显式", "Explicit"), active: false, path: null, override_count: 0 },
  ];

  const chainHtml = terraceSlabs
    .map((l, idx) => {
      const bridge = idx > 0 ? `<span class="policy-bridge" aria-hidden="true">→</span>` : "";
      const isCurrent = l.layer === activeScope;
      const selectable =
        (l.layer === "global_ui" || (l.layer === "project" && hasProject) || (l.layer === "session" && hasSession)) &&
        !isReadOnlyHistory;
      const subText =
        l.layer === "builtin"
          ? `${l.override_count} ${words("内置身份", "built-ins")}`
          : l.layer === "worker_explicit"
            ? label("highestPriority")
            : l.active
              ? `${words("已覆写", "Overrides")} ${l.override_count}`
              : words("未覆写", "Inherit");
      const inner = `<div class="policy-slab-top">
          <span class="layer-pill ${policyLayerBadgeClass(l.layer)}">${esc(policyLayerShortLabel(l.layer))}</span>
          <strong>${esc(l.label)}</strong>
        </div>
        <div class="policy-slab-sub">${esc(subText)}</div>`;
      if (selectable) {
        return `${bridge}<button type="button" class="policy-slab ${policyLayerBadgeClass(l.layer)} ${isCurrent ? "is-editing" : ""} ${l.active ? "is-active" : ""}" style="--step:${idx}" data-action="set-policy-scope" data-policy-scope="${l.layer}" title="${esc(l.path || l.label)}">${inner}</button>`;
      }
      return `${bridge}<div class="policy-slab ${policyLayerBadgeClass(l.layer)} ${l.active ? "is-active" : ""}" style="--step:${idx}" title="${esc(l.path || l.label)}">${inner}</div>`;
    })
    .join("");

  const warningsHtml =
    policy && policy.warnings.length > 0
      ? `<div class="panel-card policy-warning-card">
          <strong>安全与解析提示 (${policy.warnings.length})</strong>
          <ul style="margin:6px 0 0 18px;padding:0;">
            ${policy.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}
          </ul>
        </div>`
      : "";

  const roNotice = isReadOnlyHistory
    ? `<div class="panel-card muted">只读历史回看模式：为防止误改当前配置，已锁定修改。</div>`
    : "";

  const identitiesList: ResolvedDispatchIdentity[] = policy ? Object.values(policy.identities) : [];
  const layerIdentityMap = activeLayerRaw?.identities ?? {};
  const lockedPolicy = isReadOnlyHistory || state.savingPolicy;

  const newIdentityFormHtml = state.newIdentityOpen
    ? `<div id="new-identity-form" class="identity-editor" style="margin-top:8px;">
        <div class="cfg-row-2">
          <div class="cfg-field">
            <label class="cfg-field-label">身份 ID（小写字母/数字/-/_）</label>
            <input id="new-id-key" class="input-sm" placeholder="例如 sec-audit" ${lockedPolicy ? "disabled" : ""} />
          </div>
          <div class="cfg-field">
            <label class="cfg-field-label">显示名称</label>
            <input id="new-id-label" class="input-sm" placeholder="例如 安全审计官" ${lockedPolicy ? "disabled" : ""} />
          </div>
        </div>
        <div class="cfg-row-3" style="margin-top:6px;">
          <div class="cfg-field">
            <label class="cfg-field-label">基础角色</label>
            <select id="new-id-role" class="select-sm" ${lockedPolicy ? "disabled" : ""}>
              <option value="verifier">verifier (只读审校)</option>
              <option value="researcher">researcher (只读调研)</option>
              <option value="author">author (Worktree 写)</option>
              <option value="worker">worker (协同执行)</option>
            </select>
          </div>
          <div class="cfg-field">
            <label class="cfg-field-label">能力路由</label>
            <select id="new-id-cap" class="select-sm" ${lockedPolicy ? "disabled" : ""}>
              <option value="verifier">verifier</option>
              <option value="architect">architect</option>
              <option value="research">research</option>
              <option value="author">author</option>
              <option value="enterprise">enterprise</option>
              <option value="fanout">fanout</option>
            </select>
          </div>
          <div class="cfg-field">
            <label class="cfg-field-label">工作区模式</label>
            <select id="new-id-ws" class="select-sm" ${lockedPolicy ? "disabled" : ""}>
              <option value="inherit">inherit</option>
              <option value="share">share</option>
              <option value="branch">branch</option>
            </select>
          </div>
        </div>
        <div class="cfg-row-2" style="margin-top:6px;">
          <div class="cfg-field">
            <label class="cfg-field-label">首选后端（逗号分隔，可选）</label>
            <input id="new-id-backends" class="input-sm" placeholder="codex, grok" ${lockedPolicy ? "disabled" : ""} />
          </div>
          <div class="cfg-field">
            <label class="cfg-field-label">默认模型（可选）</label>
            <input id="new-id-model" class="input-sm" placeholder="留空则继承后端默认" ${lockedPolicy ? "disabled" : ""} />
          </div>
        </div>
        <div class="cfg-field" style="margin-top:6px;">
          <label class="cfg-field-label">身份附加 Prompt（可选）</label>
          <textarea id="new-id-prompt" class="input-sm" rows="2" placeholder="注入给该身份冷启动的系统指引..." ${lockedPolicy ? "disabled" : ""}></textarea>
        </div>
        ${renderRoleSkillField({ id: "new-id-skills", disabled: lockedPolicy })}
        <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:8px;">
          <button type="button" class="btn btn-sm-pad" data-action="toggle-new-identity">取消</button>
          <button type="button" class="btn btn-primary btn-sm-pad" data-action="create-identity" ${lockedPolicy ? "disabled" : ""}>保存到 ${esc(scopeLabel)}</button>
        </div>
      </div>`
    : "";

  const identitiesHtml = identitiesList
    .map((ident) => {
      const expanded = state.expandedIdentityId === ident.id;
      const layerIdPatch = layerIdentityMap[ident.id] ?? null;
      const hasLayerOverride = Object.prototype.hasOwnProperty.call(layerIdentityMap, ident.id);
      const isReadonlyBuiltin =
        READONLY_BUILTIN_IDENTITY_IDS.includes(ident.id as (typeof READONLY_BUILTIN_IDENTITY_IDS)[number]) &&
        activeScope !== "global_ui";
      const prefStr = (ident.preferred_backends ?? []).join(", ");
      const promptInputValue =
        activeScope === "global_ui" ? ident.system_prompt || "" : layerIdPatch?.system_prompt ?? "";
      const promptModeValue =
        activeScope === "global_ui"
          ? ident.prompt_mode || "replace"
          : layerIdPatch?.prompt_mode || ident.prompt_mode || "append";

      return `<div class="identity-card ${hasLayerOverride ? "is-overridden" : ""} ${!ident.enabled ? "is-disabled" : ""}">
        <div class="identity-card-head">
          <div class="rule-identity-label"><span class="rule-grip" aria-hidden="true">⠿</span>${renderEmployeeAvatarSvg({ backend: ident.preferred_backends?.[0] ?? "mock", model: ident.model, name: ident.id, role: ident.base_role, size: 34 })}
            <strong>${esc(ident.label)}</strong>
            <span class="mono muted">@${esc(ident.id)}</span>
            <span class="badge">${esc(ident.base_role)} · ${esc(ident.capability)}</span>
            <span class="layer-pill ${policyLayerBadgeClass(ident.source)}">${esc(policyLayerShortLabel(ident.source))} w=${ident.weight}</span>
            ${hasLayerOverride ? `<span class="badge badge-info">本层已覆写</span>` : ""}
            ${!ident.enabled ? `<span class="badge badge-err">已禁用</span>` : ""}
          </div>
          <button type="button" class="btn btn-sm-pad" data-action="toggle-identity-edit" data-identity="${esc(ident.id)}">${expanded ? "收起 ⌃" : "编辑 ⌄"}</button>
        </div>
        <div class="muted" style="font-size:11.5px;">
          后端偏好: ${esc(prefStr || "按能力默认路由")} · 模型: ${esc(ident.model || "继承后端")} · 工作区: ${esc(ident.workspace_mode || "inherit")}${ident.reports_to ? ` · 汇报→${esc(ident.reports_to)}` : ""}${ident.review_by ? ` · 审校←${esc(ident.review_by)}` : ""}
        </div>
        ${
          expanded
            ? `<div class="identity-editor" data-identity-editor="${esc(ident.id)}">
                <div class="cfg-row-2">
                  <div class="cfg-field">
                    <label class="cfg-field-label">显示名称</label>
                    <input class="input-sm" data-id-field="label" value="${esc(ident.label)}" ${lockedPolicy ? "disabled" : ""} />
                  </div>
                  <div class="cfg-field">
                    <label class="cfg-field-label">启用状态</label>
                    <label class="switch" style="margin-top:4px;">
                      <input type="checkbox" data-id-field="enabled" ${ident.enabled ? "checked" : ""} ${lockedPolicy ? "disabled" : ""} />
                      <span class="switch-track"></span>
                    </label>
                  </div>
                </div>
                <div class="cfg-row-3">
                  <div class="cfg-field">
                    <label class="cfg-field-label">基础角色${isReadonlyBuiltin ? " (只读锁定)" : ""}</label>
                    <select class="select-sm" data-id-field="base_role" ${lockedPolicy || isReadonlyBuiltin ? "disabled" : ""}>
                      ${(["author", "verifier", "researcher", "worker"] as WorkerRole[])
                        .map((r) => `<option value="${r}" ${ident.base_role === r ? "selected" : ""}>${r}</option>`)
                        .join("")}
                    </select>
                  </div>
                  <div class="cfg-field">
                    <label class="cfg-field-label">能力路由</label>
                    <select class="select-sm" data-id-field="capability" ${lockedPolicy ? "disabled" : ""}>
                      ${(["architect", "author", "verifier", "research", "enterprise", "fanout"] as CapabilityTag[])
                        .map((c) => `<option value="${c}" ${ident.capability === c ? "selected" : ""}>${c}</option>`)
                        .join("")}
                    </select>
                  </div>
                  <div class="cfg-field">
                    <label class="cfg-field-label">工作区模式</label>
                    <select class="select-sm" data-id-field="workspace_mode" ${lockedPolicy ? "disabled" : ""}>
                      ${(["inherit", "share", "branch"] as WorkspaceMode[])
                        .map((wm) => `<option value="${wm}" ${(ident.workspace_mode || "inherit") === wm ? "selected" : ""}>${wm}</option>`)
                        .join("")}
                    </select>
                  </div>
                </div>
                <div class="cfg-row-3">
                  <div class="cfg-field">
                    <label class="cfg-field-label">首选后端（逗号分隔）</label>
                    <input class="input-sm" data-id-field="preferred_backends" value="${esc(prefStr)}" placeholder="codex, cursor" ${lockedPolicy ? "disabled" : ""} />
                  </div>
                  <div class="cfg-field">
                    <label class="cfg-field-label">指定模型</label>
                    <input class="input-sm" data-id-field="model" value="${esc(ident.model || "")}" placeholder="留空继承后端默认" ${lockedPolicy ? "disabled" : ""} />
                  </div>
                  <div class="cfg-field">
                    <label class="cfg-field-label">思考强度</label>
                    <select class="select-sm" data-id-field="effort" ${lockedPolicy ? "disabled" : ""}>
                      ${EFFORT_OPTIONS.map((o) => `<option value="${esc(o.value)}" ${(ident.effort || "") === o.value ? "selected" : ""}>${esc(o.label)}</option>`).join("")}
                    </select>
                  </div>
                </div>
                <div class="cfg-row-3">
                  <div class="cfg-field">
                    <label class="cfg-field-label">汇报对象 (reports_to)</label>
                    <input class="input-sm" data-id-field="reports_to" value="${esc(ident.reports_to || "")}" placeholder="coordinator / architect" ${lockedPolicy ? "disabled" : ""} />
                  </div>
                  <div class="cfg-field">
                    <label class="cfg-field-label">审校身份 (review_by)</label>
                    <input class="input-sm" data-id-field="review_by" value="${esc(ident.review_by || "")}" placeholder="例如 verifier" ${lockedPolicy ? "disabled" : ""} />
                  </div>
                  <div class="cfg-field">
                    <label class="cfg-field-label">Prompt 合并模式</label>
                    <select class="select-sm" data-id-field="prompt_mode" ${lockedPolicy ? "disabled" : ""}>
                      <option value="replace" ${promptModeValue === "replace" ? "selected" : ""}>replace (覆盖)</option>
                      <option value="append" ${promptModeValue === "append" ? "selected" : ""}>append (逐层追加)</option>
                    </select>
                  </div>
                </div>
                <div class="cfg-field">
                  <label class="cfg-field-label">${activeScope === "global_ui" ? "身份系统 Prompt" : `本层 (${scopeLabel}) 附加/覆写 Prompt`}</label>
                  <textarea class="input-sm" rows="2" data-id-field="system_prompt" placeholder="${activeScope === "global_ui" ? "注入给该身份的规范与约束..." : "留空则继承低层 Prompt；输入内容将按合并模式作用于当前层..."}" ${lockedPolicy ? "disabled" : ""}>${esc(promptInputValue)}</textarea>
                  ${
                    activeScope !== "global_ui" && ident.system_prompt
                      ? `<div class="muted" style="font-size:11px;white-space:pre-wrap;margin-top:3px;">当前合并生效：${esc(ident.system_prompt)}</div>`
                      : ""
                  }
                </div>
                ${renderRoleSkillField({ id: "identity-edit-skills", value: layerIdPatch?.skill_paths, layered: true, disabled: lockedPolicy })}
                ${ident.skill_paths?.length ? `<small class="muted">${words("当前生效：", "Effective: ")}${esc(ident.skill_paths.join(" · "))}</small>` : ""}
                <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:4px;">
                  ${
                    hasLayerOverride
                      ? `<button type="button" class="btn btn-sm-pad" data-action="reset-identity" data-identity="${esc(ident.id)}" ${lockedPolicy ? "disabled" : ""}>${!ident.builtin && activeScope === "global_ui" ? "删除自定义身份" : "还原继承"}</button>`
                      : ""
                  }
                  <button type="button" class="btn btn-primary btn-sm-pad" data-action="save-identity" data-identity="${esc(ident.id)}" ${lockedPolicy ? "disabled" : ""}>保存至 ${esc(scopeLabel)}</button>
                </div>
              </div>`
            : ""
        }
      </div>`;
    })
    .join("");

  const topologyLinks = policy?.topology ?? [];
  const layerTopology = activeLayerRaw?.topology ?? [];
  const topologyListHtml =
    topologyLinks.length === 0
      ? `<div class="muted" style="font-size:12px;">暂无预规划组织连线，可下方添加后在「流程」Tab 中与实际执行叠加展示。</div>`
      : topologyLinks
          .map((link) => {
            const inActiveLayer = layerTopology.some(
              (l) => l.from === link.from && l.to === link.to && l.kind === link.kind,
            );
            return `<div class="topo-row">
              <span class="mono"><strong>${esc(link.from)}</strong> → <strong>${esc(link.to)}</strong></span>
              <span class="badge badge-info">${esc(graphEdgeKindLabel(link.kind))}</span>
              ${link.label ? `<span class="muted">${esc(link.label)}</span>` : ""}
              ${link.source ? `<span class="layer-pill ${policyLayerBadgeClass(link.source)}">${esc(policyLayerShortLabel(link.source))}</span>` : ""}
              ${
                inActiveLayer
                  ? `<button type="button" class="btn btn-sm-pad btn-danger" style="margin-left:auto;" data-action="remove-topo-link" data-topo-from="${esc(link.from)}" data-topo-to="${esc(link.to)}" data-topo-kind="${esc(link.kind)}" ${lockedPolicy ? "disabled" : ""}>移除</button>`
                  : `<span class="muted" style="margin-left:auto;font-size:11px;">来自低层</span>`
              }
            </div>`;
          })
          .join("");

  let backendsSectionHtml = "";
  if (activeScope === "global_ui") {
    const cardsHtml = REAL_BACKENDS.map((id) => {
      const meta = BACKEND_DISPLAY_META[id] ?? { title: id, roleHint: "" };
      const health = healthMap.get(id);
      const building = renderVendorBuildingSvg(id, 42);
      const saved = state.saved(id);
      const draft = state.draft(id);
      const dirty = state.isDirty(id);
      const saving = state.savingBackends.has(id);
      const locked = saving || isReadOnlyHistory;
      const installed = health?.installed === 1;
      const cooling = Boolean(health?.cooldown_until && health.cooldown_until > Date.now());

      const statusBadge = !draft.enabled
        ? `<span class="badge">已禁用</span>`
        : cooling
          ? `<span class="badge badge-warn">冷却中</span>`
          : installed
            ? `<span class="badge badge-ok">${esc(health?.version || "已安装")}</span>`
            : `<span class="badge badge-err">未检测到 CLI</span>`;

      const modelOpts = state.backendModels[id] ?? [];
      const curModel = draft.defaultModel;
      const matchedInList = !curModel || modelOpts.some((m) => m.id === curModel);
      const showCustomInput = draft.customMode || (Boolean(curModel) && !matchedInList);

      const modelSelectOptions = [
        `<option value="" ${!curModel && !showCustomInput ? "selected" : ""}>CLI 默认</option>`,
        ...modelOpts.map(
          (m) =>
            `<option value="${esc(m.id)}" ${!showCustomInput && curModel === m.id ? "selected" : ""}>${esc(m.label && m.label !== m.id ? `${m.label} · ${m.id}` : m.id)}</option>`,
        ),
        `<option value="__custom__" ${showCustomInput ? "selected" : ""}>自定义模型 ID...</option>`,
      ].join("");

      const effortOptionsHtml = EFFORT_OPTIONS.map(
        (opt) => `<option value="${esc(opt.value)}" ${draft.defaultEffort === opt.value ? "selected" : ""}>${esc(opt.label)}</option>`,
      ).join("");

      const savedSummary = `${saved.enabled ? "启用" : "禁用"} · ${saved.defaultModel || "CLI 默认"}${saved.defaultEffort ? ` / ${saved.defaultEffort}` : ""}`;

      return `<div id="backend-${esc(id)}" class="agent-cfg-card ${dirty ? "is-dirty" : ""} ${!draft.enabled ? "is-disabled" : ""}">
        <div class="agent-cfg-top">
          <div class="agent-cfg-id">
            ${building}
            <div class="agent-cfg-title-col">
              <div class="agent-cfg-title-row">
                <strong>${esc(meta.title.split(" (")[0])}</strong>
                ${statusBadge}
              </div>
              <div class="muted">${esc(meta.roleHint)}</div>
            </div>
          </div>
          <label class="switch" title="${draft.enabled ? "点击禁用此 Agent" : "点击启用此 Agent"}">
            <input type="checkbox" data-rule-toggle="${esc(id)}" ${draft.enabled ? "checked" : ""} ${locked ? "disabled" : ""} />
            <span class="switch-track"></span>
          </label>
        </div>

        <div class="agent-cfg-fields">
          <div class="cfg-row-2">
            <div class="cfg-field">
              <label class="cfg-field-label">默认模型</label>
              <select class="select-sm" data-cfg-model-select="${esc(id)}" ${locked ? "disabled" : ""}>${modelSelectOptions}</select>
            </div>
            <div class="cfg-field">
              <label class="cfg-field-label">思考强度</label>
              <select class="select-sm" data-cfg-effort="${esc(id)}" ${locked ? "disabled" : ""}>${effortOptionsHtml}</select>
            </div>
          </div>
          ${
            showCustomInput
              ? `<div class="cfg-field">
                  <label class="cfg-field-label">自定义模型 ID</label>
                  <input class="input-sm" data-cfg-model-custom="${esc(id)}" value="${esc(curModel)}" placeholder="输入 CLI 支持的完整模型 ID" ${locked ? "disabled" : ""} />
                </div>`
              : ""
          }
        </div>

        <div class="agent-cfg-foot">
          <span class="muted" title="${esc(savedSummary)}">${esc(savedSummary)}</span>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            ${dirty ? `<button type="button" class="btn btn-sm-pad" data-action="reset-backend-cfg" data-backend="${esc(id)}" ${locked ? "disabled" : ""}>还原</button>` : ""}
            <button type="button" class="btn btn-sm-pad ${dirty ? "btn-primary" : ""}" data-action="save-backend-cfg" data-backend="${esc(id)}" ${!dirty || locked ? "disabled" : ""}>${saving ? "保存中..." : "保存"}</button>
          </div>
        </div>
      </div>`;
    }).join("");

    backendsSectionHtml = `<section class="panel-card rules-vendors-col">
      <div class="section-head" style="margin-bottom:8px;">
        <div class="settings-head-meta">
          <span class="section-title">外包厂商默认配置（主配置 L2）</span>
          <span class="muted mono">${esc(snap.config_path || "~/.poly-swarm/backends.json")}</span>
        </div>
        <div class="settings-head-actions">
          <button type="button" class="btn btn-sm-pad" data-action="refresh-models" ${state.modelsLoading ? "disabled" : ""}>${state.modelsLoading ? "探测中..." : "↻ 刷新模型"}</button>
        </div>
      </div>
      <div class="rules-vendor-list">${cardsHtml}</div>
    </section>`;
  } else {
    const layerBackends = activeLayerRaw?.backends ?? {};
    const cardsHtml = REAL_BACKENDS.map((id) => {
      const meta = BACKEND_DISPLAY_META[id] ?? { title: id, roleHint: "" };
      const building = renderVendorBuildingSvg(id, 42);
      const pol = policy?.backends[id];
      const globallyDisabled = Boolean(pol?.globally_disabled);
      const effectiveEnabled = pol?.enabled !== false;
      const hasOverride = Boolean(layerBackends[id]);
      const modelVal = pol?.defaultModel ?? "";
      const effortVal = pol?.defaultEffort ?? "";
      const modelOpts = state.backendModels[id] ?? [];
      const locked = lockedPolicy || globallyDisabled;

      return `<div id="backend-${esc(id)}" class="agent-cfg-card ${hasOverride ? "is-dirty" : ""} ${!effectiveEnabled ? "is-disabled" : ""}" data-layer-backend-card="${esc(id)}">
        <div class="agent-cfg-top">
          <div class="agent-cfg-id">
            ${building}
            <div class="agent-cfg-title-col">
              <div class="agent-cfg-title-row">
                <strong>${esc(meta.title.split(" (")[0])}</strong>
                ${
                  globallyDisabled
                    ? `<span class="badge badge-err">全局已禁用 (锁定)</span>`
                    : `<span class="layer-pill ${policyLayerBadgeClass(pol?.enabled_source.layer)}">${esc(policyLayerShortLabel(pol?.enabled_source.layer))}</span>`
                }
                ${hasOverride ? `<span class="badge badge-info">本层覆写</span>` : ""}
              </div>
              <div class="muted">${globallyDisabled ? "主配置已全局禁用，不可在本层重新启用" : esc(meta.roleHint)}</div>
            </div>
          </div>
          <label class="switch">
            <input type="checkbox" data-layer-cfg-enabled="${esc(id)}" ${effectiveEnabled ? "checked" : ""} ${locked ? "disabled" : ""} />
            <span class="switch-track"></span>
          </label>
        </div>

        <div class="agent-cfg-fields">
          <div class="cfg-row-2">
            <div class="cfg-field">
              <label class="cfg-field-label">模型覆写 <span class="layer-pill ${policyLayerBadgeClass(pol?.model_source?.layer)}">${esc(policyLayerShortLabel(pol?.model_source?.layer))}</span></label>
              <input class="input-sm" list="dl-models-${esc(id)}" data-layer-cfg-model="${esc(id)}" value="${esc(modelVal)}" placeholder="留空表示 CLI 默认" ${locked ? "disabled" : ""} />
              <datalist id="dl-models-${esc(id)}">
                ${modelOpts.map((m) => {
                  const optLabel = m.source === "fallback" ? `${m.label || m.id} [${t("modelFallbackTag")}]` : m.label;
                  return `<option value="${esc(m.id)}"${optLabel ? ` label="${esc(optLabel)}"` : ""}></option>`;
                }).join("")}
              </datalist>
            </div>
            <div class="cfg-field">
              <label class="cfg-field-label">思考强度 <span class="layer-pill ${policyLayerBadgeClass(pol?.effort_source?.layer)}">${esc(policyLayerShortLabel(pol?.effort_source?.layer))}</span></label>
              <select class="select-sm" data-layer-cfg-effort="${esc(id)}" ${locked ? "disabled" : ""}>
                ${EFFORT_OPTIONS.map((opt) => `<option value="${esc(opt.value)}" ${effortVal === opt.value ? "selected" : ""}>${esc(opt.label)}</option>`).join("")}
              </select>
            </div>
          </div>
        </div>

        <div class="agent-cfg-foot">
          <span class="muted">生效：${effectiveEnabled ? "启用" : "禁用"} · ${esc(modelVal || "CLI 默认")}</span>
          <div style="display:flex;gap:6px;flex-shrink:0;">
            ${hasOverride ? `<button type="button" class="btn btn-sm-pad" data-action="reset-layer-backend" data-backend="${esc(id)}" ${lockedPolicy ? "disabled" : ""}>还原继承</button>` : ""}
            <button type="button" class="btn btn-primary btn-sm-pad" data-action="save-layer-backend" data-backend="${esc(id)}" ${locked ? "disabled" : ""}>覆写到 ${esc(scopeLabel)}</button>
          </div>
        </div>
      </div>`;
    }).join("");

    backendsSectionHtml = `<section class="panel-card rules-vendors-col">
      <div class="section-head" style="margin-bottom:8px;">
        <div class="settings-head-meta">
          <span class="section-title">CLI 后端模型覆写（${esc(scopeLabel)}）</span>
          <span class="muted mono">${esc(layerStatusMap.get(activeScope)?.path || "")}</span>
        </div>
        <div class="settings-head-actions">
          <button type="button" class="btn btn-sm-pad" data-action="refresh-models" ${state.modelsLoading ? "disabled" : ""}>${state.modelsLoading ? "探测中..." : "↻ 刷新模型"}</button>
        </div>
      </div>
      <div class="rules-vendor-list">${cardsHtml}</div>
    </section>`;
  }

  return `<div class="tab-scroll-pane rules-sandbox-wrap">
    ${roNotice}
    <section class="panel-card policy-terrace-card">
      <div class="section-head">
        <span class="section-title">调度规则 · 3D 阶梯优先级</span>
        <div class="pill-row">
          <button type="button" class="filter-pill ${activeScope === "global_ui" ? "active" : ""}" data-action="set-policy-scope" data-policy-scope="global_ui">主配置 (L2)</button>
          <button type="button" class="filter-pill ${activeScope === "project" ? "active" : ""}" data-action="set-policy-scope" data-policy-scope="project" ${hasProject ? "" : 'disabled title="需关联仓库目录的 Swarm"'}>项目级 (L3)</button>
          <button type="button" class="filter-pill ${activeScope === "session" ? "active" : ""}" data-action="set-policy-scope" data-policy-scope="session" ${hasSession ? "" : 'disabled title="需先在会话中创建 Swarm"'}>会话级 (L4)</button>
          ${canResetActiveScope ? `<button type="button" class="btn btn-sm-pad btn-danger" data-action="reset-policy-scope">清空本层</button>` : ""}
        </div>
      </div>
      <div class="policy-terrace-stage">${chainHtml}</div>
    </section>

    ${warningsHtml}

    <div class="rules-split-grid">
      <div class="rules-identities-col">
        <section class="panel-card">
          <div class="section-head">
            <span class="section-title">岗位路由规则 (${identitiesList.length})</span>
            <button type="button" class="btn btn-sm-pad btn-primary" data-action="toggle-new-identity" ${lockedPolicy ? "disabled" : ""}>${state.newIdentityOpen ? "收起新建" : "+ 新增自定义"}</button>
          </div>
          ${newIdentityFormHtml}
          <div class="identity-list">${identitiesHtml}</div>
        </section>

        <section class="panel-card">
          <div class="section-head">
            <span class="section-title">组织预规划拓扑 (${topologyLinks.length})</span>
            <span class="muted">当前编辑层：${esc(scopeLabel)}</span>
          </div>
          <div class="topo-list">${topologyListHtml}</div>
          <div id="topo-add-form" class="topo-add-row">
            <input id="topo-from" class="input-sm" placeholder="源节点 (如 coordinator)" ${lockedPolicy ? "disabled" : ""} />
            <select id="topo-kind" class="select-sm" ${lockedPolicy ? "disabled" : ""}>
              <option value="dispatch">派发 (dispatch)</option>
              <option value="review">审校 (review)</option>
              <option value="reports_to">汇报 (reports_to)</option>
              <option value="depends_on">依赖 (depends_on)</option>
              <option value="handoff">交接 (handoff)</option>
            </select>
            <input id="topo-to" class="input-sm" placeholder="目标节点/身份" ${lockedPolicy ? "disabled" : ""} />
            <input id="topo-label" class="input-sm" placeholder="连线说明 (可选)" ${lockedPolicy ? "disabled" : ""} />
            <button type="button" class="btn btn-primary btn-sm-pad" data-action="add-topo-link" ${lockedPolicy ? "disabled" : ""}>添加连线</button>
          </div>
        </section>
      </div>

      ${backendsSectionHtml}
    </div>

    <div class="rules-drawer-actions">
      <button type="button" class="btn" data-action="reset-policy-scope" ${canResetActiveScope ? "" : "disabled"}>${activeScope === "global_ui" ? "恢复默认" : "清空本层"}</button>
      ${activeScope === "global_ui" ? `<button type="button" class="btn btn-primary" data-action="save-all-cfg" ${REAL_BACKENDS.some((id) => state.isDirty(id)) && !state.savingAllConfigs ? "" : "disabled"}>保存更改</button>` : ""}
    </div>
  </div>`;
}

export function renderAdvancedRulesModal(
  snap: DashboardSnapshot,
  state: RuleViewState,
  open: boolean,
): string {
  if (!open) return "";
  return `<div class="drawer-scrim rules-drawer-scrim" role="presentation" data-action="close-advanced-rules">
    <section class="panel-card rules-drawer-modal" role="dialog" aria-modal="true" aria-label="${label("advancedRules")}">
      <header class="section-head rules-drawer-head">
        <div>
          <h3>${label("advancedRules")} · ${words("16 岗路由、分层策略与厂商默认配置", "Role routes, L2/L3/L4 policy layers & provider defaults")}</h3>
          <small class="muted">${words("含项目/会话策略覆写、组织预规划拓扑及多 AGY 账号默认绑定", "Includes layered policy overrides, planned links, and provider defaults")}</small>
        </div>
        <button type="button" class="btn btn-icon" data-action="close-advanced-rules" aria-label="${label("cancel")}">×</button>
      </header>
      ${renderGlobalRules(snap, state)}
    </section>
  </div>`;
}

import fs from "node:fs";
import path from "node:path";
import type {
  RegisteredCompany,
  SwarmRecord,
  TerminalTakeoverInfo,
  WorkerRecord,
} from "../shared/types.js";

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/** POSIX single quotes. A quote inside the value is encoded as `'\''`. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function unsupported(reason: string): TerminalTakeoverInfo {
  return { supported: false, command: null, reason };
}

type TakeoverCompany = Pick<RegisteredCompany, "id" | "backend" | "profile_dir" | "env_file">;

/**
 * Fixed, quoted command for resuming a headless session in the user's terminal.
 * Never interpolates extraArgs or `--last`. A worker bound to a company must
 * receive that company's profile so a bare resume cannot silently fall back to
 * the default account; private env files are rejected because they cannot be
 * reproduced in a shell one-liner.
 */
export function buildTerminalTakeover(
  worker: WorkerRecord,
  _swarm: SwarmRecord,
  company?: TakeoverCompany | null,
): TerminalTakeoverInfo {
  if (worker.role === "verifier" || worker.role === "researcher") {
    return unsupported("只读角色禁止外部终端接管。");
  }
  if (worker.state === "working") {
    return unsupported("成员正在运行，请先中断后再接管。");
  }
  if (worker.state === "killed") {
    return unsupported("成员已释放，无法接管终端会话。");
  }
  if (worker.session_protocol === "acp") {
    return unsupported("ACP 会话暂不支持直接与 TUI 互接。");
  }
  if (worker.backend.startsWith("custom:")) {
    return unsupported("自定义 ACP Agent 暂不支持原生终端接管，请继续使用 ACP 会话。");
  }
  if (worker.agy_account_id) {
    return unsupported("受管 AGY 账号使用隔离 HOME，裸命令无法保持原 profile。");
  }

  const sessionId = worker.session_id ?? "";
  if (!sessionId.trim()) {
    return unsupported("会话 ID 缺失或为空，无法接管。");
  }
  if (sessionId.startsWith("-")) {
    return unsupported("会话 ID 不能以 '-' 开头。");
  }
  if (CONTROL_CHARS.test(sessionId)) {
    return unsupported("会话 ID 含有控制字符，已拒绝接管。");
  }

  const cwd = worker.workspace_path ?? "";
  if (!cwd || CONTROL_CHARS.test(cwd)) {
    return unsupported("工作区路径缺失或含有控制字符。");
  }
  if (!fs.existsSync(cwd)) {
    return unsupported("工作区路径不存在，无法接管。");
  }

  const q = shellSingleQuote;
  let envPrefix = "";
  if (worker.company_id) {
    if (!company || company.backend !== worker.backend) {
      return unsupported("绑定独立公司的成员未提供公司配置，拒绝生成裸终端接管命令。");
    }
    if (company.id !== worker.company_id) {
      return unsupported("绑定的公司配置与成员公司不匹配，拒绝生成终端接管命令。");
    }
    if (company.env_file) {
      return unsupported("绑定私密环境变量文件的公司暂不支持裸终端接管。");
    }
    if (company.profile_dir) {
      const profileDir = company.profile_dir;
      if (!path.isAbsolute(profileDir) || CONTROL_CHARS.test(profileDir)) {
        return unsupported("公司配置目录无效或含有控制字符，已拒绝接管。");
      }
      if (worker.backend === "claude-code") {
        envPrefix = `CLAUDE_CONFIG_DIR=${q(profileDir)} `;
      } else if (worker.backend === "codex") {
        envPrefix = `CODEX_HOME=${q(profileDir)} `;
      } else {
        return unsupported("该公司后端暂不支持带隔离目录的终端接管。");
      }
    }
  }

  let command: string;
  switch (worker.backend) {
    case "claude-code":
      command = `cd ${q(cwd)} && ${envPrefix}claude --resume ${q(sessionId)}`;
      break;
    case "codex":
      command = `cd ${q(cwd)} && ${envPrefix}codex resume ${q(sessionId)}`;
      break;
    case "grok":
      command = `cd ${q(cwd)} && grok -r ${q(sessionId)} --cwd ${q(cwd)}`;
      break;
    case "codebuddy":
      command = `cd ${q(cwd)} && codebuddy -r ${q(sessionId)}`;
      break;
    case "cursor":
      command = `cd ${q(cwd)} && cursor-agent --resume ${q(sessionId)} --workspace ${q(cwd)}`;
      break;
    case "agy":
      command = `cd ${q(cwd)} && agy --conversation ${q(sessionId)}`;
      break;
    default:
      return unsupported("当前后端暂不支持原生终端会话接管。");
  }
  return { supported: true, command, reason: null };
}

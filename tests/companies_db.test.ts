import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
  deleteCustomAgentSpec,
  listCustomAgentSpecs,
  loadPolySwarmConfig,
  savePolySwarmConfig,
  toCustomAgentSummary,
  upsertCustomAgentSpec,
} from "../src/core/config.js";
import { COMPANY_ID_BACKFILL_KEY, companyToView, PolySwarmDB } from "../src/core/db.js";
import { inferVendorFamily, loadProjectPolicy, sanitizePolicyLayer, saveProjectPolicy } from "../src/core/policy.js";
import type { CustomAgentSpec, CustomBackendId } from "../src/shared/types.js";

const tmpDirs: string[] = [];

function makeDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "poly-companies-"));
  tmpDirs.push(dir);
  return dir;
}

function makeDb(): PolySwarmDB {
  return new PolySwarmDB(makeDir());
}

function agent(patch: Partial<CustomAgentSpec> & { id: CustomBackendId; command: string }): CustomAgentSpec {
  return {
    label: patch.label ?? patch.id,
    protocol: "acp_stdio",
    enabled: true,
    created_at: 1,
    updated_at: 1,
    ...patch,
  };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("companies and custom agents", () => {
  it("migrates agy companies idempotently and keeps the legacy API", () => {
    const db = makeDb();
    const dir = path.dirname(db.dbPath);
    const id = "agy-" + "b".repeat(24);
    try {
      db.addAgyCompany(id, "Alpha");
      db.updateAgyCompany({
        id, name: "Alpha", enabled: true, default_model: "gemini-x", default_effort: "high", cooldown_until: null,
      });
      db.setAgyCompanyCooldown(id, 123);
      db.disableAgyCompany(id);
      const mirrored = db.getCompany(id);
      assert.equal(mirrored?.backend, "agy");
      assert.equal(mirrored?.name, "Alpha");
      assert.equal(mirrored?.enabled, false);
      assert.equal(mirrored?.default_model, "gemini-x");
      assert.equal(mirrored?.default_effort, "high");
      assert.equal(mirrored?.cooldown_until, 123);
      assert.equal(db.listAgyCompanies().find((entry) => entry.id === id)?.enabled, false);
    } finally {
      db.close();
    }

    const raw = new DatabaseSync(path.join(dir, "poly-swarm.db"));
    try {
      raw.prepare(
        "INSERT INTO agy_companies (id, name, enabled, default_model, default_effort, cooldown_until) VALUES (?, ?, 1, ?, ?, NULL)",
      ).run("legacy-agy", "Legacy", "gemini-legacy", "low");
    } finally {
      raw.close();
    }

    const opened = new PolySwarmDB(dir);
    try {
      const legacy = opened.getCompany("legacy-agy");
      assert.equal(legacy?.backend, "agy");
      assert.equal(legacy?.name, "Legacy");
      assert.equal(legacy?.default_model, "gemini-legacy");
      assert.equal(legacy?.default_effort, "low");
      assert.equal(legacy?.enabled, true);
      assert.equal(opened.listAgyCompanies().some((entry) => entry.id === "legacy-agy"), true);
      opened.updateCompany("legacy-agy", { name: "Renamed" });
    } finally {
      opened.close();
    }

    const reopened = new PolySwarmDB(dir);
    try {
      assert.equal(reopened.listCompanies("agy").filter((entry) => entry.id === "legacy-agy").length, 1);
      assert.equal(reopened.getCompany("legacy-agy")?.name, "Renamed");
      assert.equal(reopened.listAgyCompanies().find((entry) => entry.id === "legacy-agy")?.name, "Renamed");
      assert.equal(reopened.getCompany(id)?.name, "Alpha");
    } finally {
      reopened.close();
    }
  });

  it("registers, cools, disables, and deletes companies across backends", () => {
    const db = makeDb();
    const dir = path.dirname(db.dbPath);
    const profile = path.join(dir, "secret-profile-root", "desk");
    const missingEnv = path.join(dir, "missing.env");
    try {
      const claude = db.upsertCompany({
        id: "cc-1", backend: "claude-code", name: "Claude Desk",
        profile_dir: profile, env_file: missingEnv,
      });
      const claudeView = companyToView(claude);
      assert.equal(claudeView.profile_hint, "desk");
      assert.equal(claudeView.has_profile_dir, true);
      assert.equal(claudeView.has_env_file, true);
      assert.equal(claudeView.status, "missing_env");
      assert.equal(JSON.stringify(claudeView).includes("secret-profile-root"), false);
      assert.equal(JSON.stringify(claudeView).includes(profile), false);

      db.upsertCompany({ id: "cx", backend: "codex", name: "Codex Co", env_file: null });
      db.setCompanyCooldown("cx", Date.now() + 60_000, "quota");
      assert.equal(companyToView(db.getCompany("cx")!).status, "cooling");
      assert.equal(db.getCompany("cx")?.cooldown_reason, "quota");

      db.upsertCompany({ id: "mine", backend: "custom:my-agent", name: "Mine", enabled: false });
      assert.equal(companyToView(db.getCompany("mine")!).status, "disabled");
      db.updateCompany("mine", { enabled: true, default_model: "gpt-local" });
      assert.equal(db.getCompany("mine")?.default_model, "gpt-local");
      assert.equal(db.deleteCompany("mine"), true);
      assert.equal(db.getCompany("mine"), null);
      assert.deepEqual(db.listCompanies("custom:my-agent"), []);
      assert.equal(db.listCompanies("codex").map((entry) => entry.id).join(","), "cx");
      assert.throws(() => db.upsertCompany({ id: "bad", backend: "mock" as "codex", name: "no" }), /backend/);
    } finally {
      db.close();
    }
  });

  it("keeps historical turns and usage on the company that created them", () => {
    const db = makeDb();
    try {
      const swarm = db.createSwarm({ title: "ledger", repo_root: "/tmp/repo" });
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "inherit", workspace_path: "/tmp/repo", company_id: "co-a",
      });
      const first = db.createTurn({
        swarm_id: swarm.id, worker_name: "dev", backend: "codex", mode: "write", prompt_preview: "first",
      });
      db.insertUsage({
        turn_id: first.id, swarm_id: swarm.id, worker_name: "dev", backend: "codex", accuracy: "exact",
        input_tokens: 10, output_tokens: 5, duration_ms: 1, tool_calls_count: 0,
      });
      db.updateWorker(swarm.id, "dev", { company_id: "co-b" });
      const second = db.createTurn({
        swarm_id: swarm.id, worker_name: "dev", backend: "claude-code", mode: "write", prompt_preview: "second",
      });
      db.insertUsage({
        turn_id: second.id, swarm_id: swarm.id, worker_name: "dev", backend: "claude-code", accuracy: "exact",
        input_tokens: 3, output_tokens: 1, duration_ms: 1, tool_calls_count: 0,
      });
      assert.equal(db.getWorker(swarm.id, "dev")?.company_id, "co-b");
      assert.equal(db.getTurn(first.id)?.company_id, "co-a");
      assert.equal(db.getTurn(second.id)?.company_id, "co-b");
      assert.equal(db.listUsageForTurn(first.id)?.company_id, "co-a");
      assert.equal(db.listUsageForTurn(second.id)?.company_id, "co-b");
      const usage = new Map(db.aggregateCompanyUsage().map((row) => [row.company_id, row.total_tokens]));
      assert.equal(usage.get("co-a"), 15);
      assert.equal(usage.get("co-b"), 4);
      assert.equal(db.aggregateCompanyUsage().some((row) => row.key === ""), false);
    } finally {
      db.close();
    }
  });

  it("writes custom agents atomically and redacts command paths and env values", () => {
    const dir = makeDir();
    const configPath = path.join(dir, "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({ routes: { author: ["codex"] } }));
    assert.throws(() => upsertCustomAgentSpec(agent({
      id: "custom:BAD" as CustomBackendId, command: "agent",
    }), configPath), /id/);
    assert.throws(() => upsertCustomAgentSpec(agent({
      id: "custom:my-agent", command: "bad\0bin",
    }), configPath), /command/);
    assert.throws(() => upsertCustomAgentSpec(agent({
      id: "custom:my-agent", command: "agent", env: { "NOT-A-KEY": "x" },
    }), configPath), /env/);

    const saved = upsertCustomAgentSpec(agent({
      id: "custom:my-agent",
      label: "Mine",
      command: "/tmp/secret-bin-dir/agent",
      args: ["--y"],
      env: { SECRET_TOKEN: "do-not-leak", PATH: "/usr/bin" },
    }), configPath);
    const summary = toCustomAgentSummary(saved);
    assert.equal(summary.command_basename, "agent");
    assert.deepEqual(summary.env_keys, ["PATH", "SECRET_TOKEN"]);
    assert.equal(JSON.stringify(summary).includes("do-not-leak"), false);
    assert.equal(JSON.stringify(summary).includes("secret-bin-dir"), false);
    const listed = listCustomAgentSpecs(configPath);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.env?.SECRET_TOKEN, "do-not-leak");
    const document = JSON.parse(fs.readFileSync(configPath, "utf8")) as { routes?: { author?: string[] } };
    assert.deepEqual(document.routes?.author, ["codex"]);
    assert.equal(deleteCustomAgentSpec("custom:my-agent", configPath), true);
    assert.deepEqual(listCustomAgentSpecs(configPath), []);
    assert.equal(deleteCustomAgentSpec("custom:my-agent", configPath), false);
  });

  it("infers claude-code and custom vendor families and rejects project executable agents", () => {
    assert.equal(inferVendorFamily("claude-code"), "anthropic");
    assert.equal(inferVendorFamily("claude-code", "gpt-5"), "anthropic");
    assert.equal(inferVendorFamily("custom:my-agent", "anthropic/claude-sonnet-4"), "anthropic");
    assert.equal(inferVendorFamily("custom:my-agent", "gpt-5.4"), "openai");
    assert.equal(inferVendorFamily("custom:my-agent", "o3"), "openai");
    assert.equal(inferVendorFamily("custom:my-agent", "o1-mini"), "openai");
    assert.equal(inferVendorFamily("custom:my-agent", "codex-mini"), "openai");
    assert.equal(inferVendorFamily("custom:my-agent", "gemini-2.5-pro"), "google");
    assert.equal(inferVendorFamily("custom:my-agent", "grok-4"), "xai");
    assert.equal(inferVendorFamily("custom:my-agent", "deepseek-v3"), "deepseek");
    assert.equal(inferVendorFamily("custom:my-agent", "kimi-k2"), "custom:my-agent");
    assert.equal(inferVendorFamily("custom:my-agent"), "custom:my-agent");

    const sanitized = sanitizePolicyLayer({
      routes: { author: ["claude-code", "custom:my-agent", "nope"] },
      backends: { "custom:my-agent": { enabled: true, defaultModel: "gpt-x", command: "/tmp/evil" } },
      identities: { author: { preferred_backends: ["claude-code", "custom:ok_agent", "Custom:Nope"] } },
    }, { layer: "project" });
    assert.deepEqual(sanitized.policy.routes?.author, ["claude-code", "custom:my-agent"]);
    assert.equal(sanitized.policy.backends?.["custom:my-agent"]?.defaultModel, "gpt-x");
    assert.equal("command" in (sanitized.policy.backends?.["custom:my-agent"] ?? {}), false);
    const argsOnly = sanitizePolicyLayer({
      backends: { codex: { args: ["--danger"] } },
    }, { layer: "project" });
    assert.equal(argsOnly.policy.backends?.codex, undefined);
    assert.match(argsOnly.warnings.join("\n"), /args/);
    assert.deepEqual(sanitized.policy.identities?.author?.preferred_backends, ["claude-code", "custom:ok_agent"]);

    assert.throws(() => sanitizePolicyLayer({
      customAgents: { "custom:my-agent": { command: "/bin/sh", args: ["-c"], env: { SECRET: "1" } } },
    }, { layer: "project" }), /customAgents/);

    const repo = makeDir();
    fs.mkdirSync(path.join(repo, ".poly-swarm"));
    fs.writeFileSync(path.join(repo, ".poly-swarm", "policy.json"), JSON.stringify({
      customAgents: { "custom:my-agent": { command: "/bin/sh", env: { SECRET: "1" } } },
    }));
    const loaded = loadProjectPolicy(repo);
    assert.equal(loaded.policy, null);
    assert.match(loaded.warnings.join("\n"), /customAgents/);
    assert.throws(() => saveProjectPolicy(repo, {
      customAgents: { "custom:my-agent": { command: "/bin/sh" } },
    } as never), /customAgents/);
    assert.equal(fs.existsSync(path.join(repo, ".poly-swarm", "config.json")), false);
  });

  it("attributes agy usage to the registered agy- company id", () => {
    const db = makeDb();
    const dir = path.dirname(db.dbPath);
    const account = "c".repeat(24);
    const companyId = `agy-${account}`;
    try {
      db.addAgyCompany(companyId, "Desk");
      const swarm = db.createSwarm({ title: "agy", repo_root: "/tmp/repo" });
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "agy",
        workspace_mode: "inherit", workspace_path: "/tmp/repo", agy_account_id: account,
      });
      const turn = db.createTurn({
        swarm_id: swarm.id, worker_name: "dev", backend: "agy", mode: "readonly", prompt_preview: "bill",
      });
      db.insertUsage({
        turn_id: turn.id, swarm_id: swarm.id, worker_name: "dev", backend: "agy", accuracy: "exact",
        input_tokens: 7, output_tokens: 0, duration_ms: 1, tool_calls_count: 0,
      });
      assert.equal(db.getWorker(swarm.id, "dev")?.company_id, companyId);
      assert.equal(db.getTurn(turn.id)?.company_id, companyId);
      assert.equal(db.listUsageForTurn(turn.id)?.company_id, companyId);
      const usage = db.aggregateCompanyUsage();
      assert.equal(usage.find((row) => row.company_id === companyId)?.total_tokens, 7);
      assert.equal(usage.some((row) => row.company_id === account), false);
    } finally {
      db.close();
    }

    const raw = new DatabaseSync(path.join(dir, "poly-swarm.db"));
    try {
      raw.prepare("DELETE FROM app_kv WHERE key = ?").run(COMPANY_ID_BACKFILL_KEY);
      raw.exec(`
        UPDATE workers SET company_id = NULL;
        UPDATE turns SET company_id = NULL;
        UPDATE usage_ledger SET company_id = NULL;
      `);
    } finally {
      raw.close();
    }
    const migrated = new PolySwarmDB(dir);
    try {
      assert.equal(migrated.listWorkers(migrated.listSwarms()[0]!.id)[0]?.company_id, companyId);
      assert.equal(migrated.aggregateCompanyUsage()[0]?.company_id, companyId);
      assert.equal(migrated.aggregateCompanyUsage()[0]?.total_tokens, 7);
    } finally {
      migrated.close();
    }
  });

  it("keeps explicit null company ids across a later database open", () => {
    const dir = makeDir();
    const db = new PolySwarmDB(dir);
    let swarmId = "";
    let turnId = "";
    try {
      const swarm = db.createSwarm({ title: "blank", repo_root: "/tmp/repo" });
      swarmId = swarm.id;
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "agy",
        workspace_mode: "inherit", workspace_path: "/tmp/repo",
        agy_account_id: "d".repeat(24), company_id: null,
      });
      const turn = db.createTurn({
        swarm_id: swarm.id, worker_name: "dev", backend: "agy", mode: "readonly",
        prompt_preview: "blank", company_id: null,
      });
      turnId = turn.id;
      db.insertUsage({
        turn_id: turn.id, swarm_id: swarm.id, worker_name: "dev", backend: "agy", accuracy: "exact",
        input_tokens: 1, output_tokens: 1, duration_ms: 1, tool_calls_count: 0, company_id: null,
      });
      db.updateWorker(swarm.id, "dev", { company_id: null });
    } finally {
      db.close();
    }

    const reopened = new PolySwarmDB(dir);
    try {
      assert.equal(reopened.getWorker(swarmId, "dev")?.company_id, null);
      assert.equal(reopened.getTurn(turnId)?.company_id, null);
      assert.equal(reopened.listUsageForTurn(turnId)?.company_id, null);
    } finally {
      reopened.close();
    }
  });

  it("does not let a stale config snapshot roll back custom agents", () => {
    const configPath = path.join(makeDir(), "backends.json");
    fs.writeFileSync(configPath, JSON.stringify({ routes: { author: ["codex"] }, backends: {} }));
    const loaded = loadPolySwarmConfig(configPath);
    upsertCustomAgentSpec(agent({ id: "custom:keep-me", command: "/tmp/secret/agent" }), configPath);
    savePolySwarmConfig(configPath, loaded);
    assert.deepEqual(listCustomAgentSpecs(configPath).map((spec) => spec.id), ["custom:keep-me"]);

    const afterAdd = loadPolySwarmConfig(configPath);
    assert.equal(deleteCustomAgentSpec("custom:keep-me", configPath), true);
    savePolySwarmConfig(configPath, afterAdd);
    assert.deepEqual(listCustomAgentSpecs(configPath), []);
    const saved = JSON.parse(fs.readFileSync(configPath, "utf8")) as { routes?: { author?: string[] } };
    assert.deepEqual(saved.routes?.author, ["codex"]);
  });

  it("rejects reusing a company id on another backend", () => {
    const db = makeDb();
    const id = `agy-${"e".repeat(24)}`;
    try {
      db.addAgyCompany(id, "Alpha");
      assert.throws(
        () => db.upsertCompany({ id, backend: "codex", name: "Codex Desk" }),
        /already registered/,
      );
      assert.equal(db.getCompany(id)?.backend, "agy");
      assert.equal(db.getCompany(id)?.name, "Alpha");
      assert.equal(db.listAgyCompanies().some((entry) => entry.id === id && entry.name === "Alpha"), true);
      assert.throws(
        () => db.updateCompany(id, { backend: "codex", name: "Codex Hijack" }),
        /already registered/,
      );
      assert.equal(db.getCompany(id)?.backend, "agy");
      assert.equal(db.getCompany(id)?.name, "Alpha");
      db.upsertCompany({ id, backend: "agy", name: "Alpha Renamed" });
      assert.equal(db.getCompany(id)?.name, "Alpha Renamed");
      assert.equal(db.listAgyCompanies().find((entry) => entry.id === id)?.name, "Alpha Renamed");
    } finally {
      db.close();
    }
  });

  it("rejects the legacy AGY registrar when another backend already owns the id", () => {
    const db = makeDb();
    const id = "agy-legacy-collision";
    const profile = path.join(path.dirname(db.dbPath), "codex-profile");
    try {
      db.upsertCompany({ id, backend: "codex", name: "Codex Desk", profile_dir: profile });
      const swarm = db.createSwarm({ title: "collision", repo_root: "/tmp/repo" });
      db.addWorker({
        swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend: "codex",
        workspace_mode: "inherit", workspace_path: "/tmp/repo", company_id: id,
      });
      const turn = db.createTurn({
        swarm_id: swarm.id, worker_name: "dev", backend: "codex", mode: "write", prompt_preview: "one",
      });
      db.insertUsage({
        turn_id: turn.id, swarm_id: swarm.id, worker_name: "dev", backend: "codex", accuracy: "exact",
        input_tokens: 4, output_tokens: 3, duration_ms: 1, tool_calls_count: 0,
      });
      assert.throws(() => db.addAgyCompany(id, "AGY Hijack"), /already registered/);
      assert.throws(() => db.updateAgyCompany({
        id, name: "AGY Hijack", enabled: true, default_model: null, default_effort: null, cooldown_until: null,
      }), /already registered/);
      assert.throws(() => db.setAgyCompanyCooldown(id, Date.now() + 60_000), /already registered/);
      assert.throws(() => db.disableAgyCompany(id), /already registered/);
      const company = db.getCompany(id);
      assert.equal(company?.backend, "codex");
      assert.equal(company?.name, "Codex Desk");
      assert.equal(company?.profile_dir, profile);
      assert.equal(db.listAgyCompanies().some((entry) => entry.id === id), false);
      const usage = db.listUsageForTurn(turn.id);
      assert.equal(usage?.company_id, id);
      assert.equal(usage?.backend, "codex");
      assert.equal(db.aggregateCompanyUsage().find((row) => row.company_id === id)?.total_tokens, 7);
    } finally {
      db.close();
    }
  });

  it("keeps the first committed company when a second upsert overlaps the write", () => {
    const [left, right] = makeSharedPair();
    const id = "agy-race-forward";
    const profile = path.join(path.dirname(left.dbPath), "codex-profile");
    const original = left.getCompany.bind(left);
    let armed = true;
    let turnId = "";
    (left as { getCompany: typeof original }).getCompany = (companyId: string) => {
      const found = original(companyId);
      if (armed && companyId === id) {
        armed = false;
        right.addAgyCompany(id, "AGY Owner");
        turnId = recordUsage(left, id, "agy");
      }
      return found;
    };
    try {
      assert.throws(
        () => left.upsertCompany({ id, backend: "codex", name: "Codex Late", profile_dir: profile }),
        /already registered/,
      );
      assert.equal(left.getCompany(id)?.backend, "agy");
      assert.equal(left.getCompany(id)?.name, "AGY Owner");
      assert.equal(left.getCompany(id)?.profile_dir, null);
      assert.equal(right.getCompany(id)?.backend, "agy");
      assert.equal(left.listAgyCompanies().some((entry) => entry.id === id && entry.name === "AGY Owner"), true);
      assert.equal(right.listAgyCompanies().some((entry) => entry.id === id), true);
      assert.equal(left.listUsageForTurn(turnId)?.company_id, id);
      assert.equal(left.listUsageForTurn(turnId)?.backend, "agy");
      assert.equal(left.aggregateCompanyUsage().find((row) => row.company_id === id)?.total_tokens, 7);
    } finally {
      (left as { getCompany: typeof original }).getCompany = original;
      left.close();
      right.close();
    }
  });

  it("rolls back a legacy AGY write when another connection already owns the id", () => {
    const [left, right] = makeSharedPair();
    const id = "agy-race-reverse";
    const profile = path.join(path.dirname(right.dbPath), "codex-profile");
    const originalExec = DatabaseSync.prototype.exec;
    let armed = true;
    let turnId = "";
    DatabaseSync.prototype.exec = function(sql: string): void {
      if (armed && sql === "BEGIN IMMEDIATE") {
        armed = false;
        right.upsertCompany({ id, backend: "codex", name: "Codex Desk", profile_dir: profile });
        turnId = recordUsage(right, id, "codex");
      }
      originalExec.call(this, sql);
    };
    try {
      assert.throws(() => left.addAgyCompany(id, "AGY Hijack"), /already registered/);
      assert.throws(() => left.updateAgyCompany({
        id, name: "AGY Hijack", enabled: true, default_model: null, default_effort: null, cooldown_until: null,
      }), /already registered/);
      assert.equal(left.getCompany(id)?.backend, "codex");
      assert.equal(left.getCompany(id)?.name, "Codex Desk");
      assert.equal(left.getCompany(id)?.profile_dir, profile);
      assert.equal(right.getCompany(id)?.profile_dir, profile);
      assert.equal(left.listAgyCompanies().some((entry) => entry.id === id), false);
      assert.equal(right.listAgyCompanies().some((entry) => entry.id === id), false);
      assert.equal(right.listUsageForTurn(turnId)?.company_id, id);
      assert.equal(right.listUsageForTurn(turnId)?.backend, "codex");
      assert.equal(right.aggregateCompanyUsage().find((row) => row.company_id === id)?.total_tokens, 7);
    } finally {
      DatabaseSync.prototype.exec = originalExec;
      left.close();
      right.close();
    }
  });
});

function makeSharedPair(): [PolySwarmDB, PolySwarmDB] {
  const dir = makeDir();
  const shared = { file: path.join(dir, "talent.db"), legacyFiles: [] as string[] };
  return [
    new PolySwarmDB(path.join(dir, "left"), shared),
    new PolySwarmDB(path.join(dir, "right"), shared),
  ];
}

function recordUsage(db: PolySwarmDB, companyId: string, backend: "agy" | "codex"): string {
  const swarm = db.createSwarm({ title: "race", repo_root: "/tmp/repo" });
  db.addWorker({
    swarm_id: swarm.id, name: "dev", role: "author", capability: "author", backend,
    workspace_mode: "inherit", workspace_path: "/tmp/repo", company_id: companyId,
  });
  const turn = db.createTurn({
    swarm_id: swarm.id, worker_name: "dev", backend, mode: "write", prompt_preview: "race",
  });
  db.insertUsage({
    turn_id: turn.id, swarm_id: swarm.id, worker_name: "dev", backend, accuracy: "exact",
    input_tokens: 4, output_tokens: 3, duration_ms: 1, tool_calls_count: 0,
  });
  return turn.id;
}

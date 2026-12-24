import fs from "node:fs";
import { randomUUID } from "node:crypto";

/** Keep the installer's own Node, but not Homebrew's disposable version directory. */
export function persistentNodePath(execPath = process.execPath) {
  const real = fs.realpathSync(execPath);
  const brew = /^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(real);
  if (brew) {
    const [, prefix, formula] = brew;
    const stable = formula === "node" ? `${prefix}/bin/node` : `${prefix}/opt/${formula}/bin/node`;
    if (fs.existsSync(stable) && fs.realpathSync(stable) === real) return stable;
  }
  return execPath;
}

/** Preserve any existing valid config; only normalize defaults for a fresh install. */
export function readHostBackendsConfig(target, initialize) {
  if (fs.existsSync(target)) {
    let current;
    try {
      current = JSON.parse(fs.readFileSync(target, "utf8"));
    } catch {
      throw new Error(`Existing backend config is not valid JSON; left unchanged: ${target}`);
    }
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      throw new Error(`Existing backend config must be a JSON object; left unchanged: ${target}`);
    }
    for (const key of ["backends", "routes"]) {
      const value = current[key];
      if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
        throw new Error(`Existing backend config has an invalid '${key}' object; left unchanged: ${target}`);
      }
    }
    if (current.backends && Object.values(current.backends).some((value) => !value || typeof value !== "object" || Array.isArray(value))) {
      throw new Error(`Existing backend config has an invalid backend entry; left unchanged: ${target}`);
    }
    return { config: current, needsWrite: false };
  }
  return { config: initialize({}), needsWrite: true };
}

/** Atomically persist defaults for a first install while keeping private file mode. */
export function writeInitialHostBackendsConfig(target, normalized) {
  const nextFile = `${target}.${process.pid}.${randomUUID()}.next`;
  try {
    fs.writeFileSync(nextFile, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    fs.chmodSync(nextFile, 0o600);
    try {
      fs.linkSync(nextFile, target);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") {
        throw new Error(`Backend config was created after install preflight; left unchanged: ${target}`);
      }
      throw err;
    }
  } finally {
    fs.rmSync(nextFile, { force: true });
  }
}

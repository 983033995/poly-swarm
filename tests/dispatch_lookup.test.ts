import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { dispatchLookupEvidence } from "../src/core/dispatch_lookup.js";

it("locates literal symbols and does not claim exhaustiveness across skipped links", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dispatch-lookup-"));
  try {
    const src = path.join(root, "src");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "record.ts"), "const PretendController = 0;\nclass Controller {} // local text\n");
    fs.writeFileSync(path.join(src, "secret.ts"), "const NeverExpose = 1;");
    assert.equal(dispatchLookupEvidence(root, [
      { directory: "src", symbol: "Controller" },
      { directory: "src", symbol: "NeverExpose" },
    ]), 'Controller in src: "src/record.ts":2\nNeverExpose in src: no match in scanned source files');
    const excluded = path.join(src, "credentials", "nested");
    fs.mkdirSync(excluded, { recursive: true });
    fs.writeFileSync(path.join(excluded, "record.ts"), "class InternalController {}");
    assert.equal(dispatchLookupEvidence(root, [
      { directory: "src/credentials/nested", symbol: "InternalController" },
    ]), "InternalController in src/credentials/nested: not scanned (directory excluded)");
    fs.symlinkSync(os.tmpdir(), path.join(src, "other"));
    assert.equal(dispatchLookupEvidence(root, [{ directory: "src", symbol: "Unknown" }]), "Unknown in src: no match observed; scan incomplete");
    assert.throws(() => dispatchLookupEvidence(root, [{ directory: "../other", symbol: "Controller" }]));
    assert.throws(() => dispatchLookupEvidence(root, [{ directory: "src", symbol: ".*" }]));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

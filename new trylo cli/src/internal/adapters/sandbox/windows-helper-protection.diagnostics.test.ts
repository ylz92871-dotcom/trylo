import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("helper diagnostics belong to the failed call and never write over the terminal", { skip: process.platform !== "win32" }, () => {
  const module = new URL("./windows-helper-protection.js", import.meta.url).href;
  // A nonexistent target fails at Get-Item, before any cache mutation or permission change.
  const missing = join(tmpdir(), "不存在-" + randomUUID());
  const program = [
    "const {protectWindowsCacheTarget}=await import(process.argv[1]);",
    "try { protectWindowsCacheTarget({kind:'directory',path:process.argv[2],state:'existing'},process.env); }",
    "catch (error) { console.log(error.message); }",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", program, module, missing], {
    windowsHide: true, encoding: "utf8", timeout: 40000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /private helper protection failed; no command was run/);
  assert.equal(result.stderr, "");
  assert.doesNotMatch(result.stdout, /�/);
});

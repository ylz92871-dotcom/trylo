import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { testScratchPath } from "../../testing/scratch.js";
import { createProcessSessionRegistry } from "./session-registry.js";
import { spawnOwnedProcess } from "./owned-process.js";
import { terminateProcessTree } from "./process-tree.js";

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !predicate(); i++) await sleep(50);
  assert.ok(predicate(), "native lifecycle did not converge");
}

for (const ending of ["root_exit", "owner_killed", "concurrent_stop"] as const) {
  test(`Windows job releases the grandchild and its file after ${ending}`, { timeout: 25_000 }, async t => {
    if (process.platform !== "win32") return t.skip("Windows Job Object only");
    const base = testScratchPath("windows-job");
    mkdirSync(base, { recursive: true });
    const cwd = mkdtempSync(join(base, "中文 with spaces "));
    const marker = join(cwd, "孙进程.json");
    const lock = join(cwd, "持有 文件");
    writeFileSync(join(cwd, "孙进程.cjs"), `
      const fs = require("node:fs");
      const fd = fs.openSync(${JSON.stringify(lock)}, "w");
      fs.writeSync(fd, "live");
      fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
      setInterval(() => {}, 1000);
    `);
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const quote = (value: string): string => "'" + value.replaceAll("'", "''") + "'";
    const command = `$ErrorActionPreference = 'Stop'; $p = Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${quote('"' + join(cwd, "孙进程.cjs") + '"')} -NoNewWindow -PassThru; `
      + (ending === "root_exit" ? `while (!(Test-Path -LiteralPath ${quote(marker)})) { Start-Sleep -Milliseconds 20 }; exit 23` : "$p.WaitForExit(); exit $p.ExitCode");
    const registry = createProcessSessionRegistry();
    let descendant: number | undefined;
    try {
      const session = await registry.start({ id: "", argv: [powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")],
        cwd, env: Object.fromEntries(Object.entries(process.env).filter((pair): pair is [string, string] => pair[1] !== undefined)), tty: false, rows: 24, cols: 80, maxBufferBytes: 4096 });
      await until(() => existsSync(marker));
      const info = JSON.parse(readFileSync(marker, "utf8")) as { pid: number; cwd: string };
      descendant = info.pid;
      assert.equal(info.cwd, cwd);
      if (ending === "owner_killed") process.kill(session.pid!);
      if (ending === "concurrent_stop") {
        const stopped = await Promise.all([registry.stop(session.id), registry.stop(session.id)]);
        assert.ok(stopped.every(result => result.ok));
      }
      await until(() => registry.get(session.id)?.status !== "running");
      await until(() => !running(info.pid));
      if (ending === "root_exit") assert.equal(registry.get(session.id)?.exitCode, 23);
      rmSync(lock);
      assert.ok(!existsSync(lock), "the dead tree released the locked file");
    } finally {
      await registry.shutdown();
      if (descendant !== undefined && running(descendant)) await terminateProcessTree({ pid: descendant, exitCode: null, kill: () => process.kill(descendant!) });
      rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  });
}

test("Windows owned launch preserves raw stdin, argument quoting and the target environment", { timeout: 15_000 }, async t => {
  if (process.platform !== "win32") return t.skip("Windows Job Object only");
  const args = ["", "中文 with spaces", 'quote"inside', "trailing\\", "dollar$(`literal`)"];
  const modulePath = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules");
  const child = spawnOwnedProcess(process.execPath, ["-e", `
    let input = "";
    process.stdin.on("data", bytes => input += bytes.toString("utf8"));
    process.stdin.on("end", () => console.log(JSON.stringify({ args: process.argv.slice(1), input,
      privateSpec: process.env.TRYLO_PROCESS_JOB_SPEC, secret: process.env.TRYLO_TEST_PRIVATE,
      modulePath: process.env.PSModulePath })));
  `, ...args], { stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PSModulePath: modulePath, TRYLO_PROCESS_JOB_SPEC: "original-value", TRYLO_TEST_PRIVATE: "fixture-value" }, windowsHide: true });
  let stdout = "", stderr = "";
  child.stdout!.on("data", bytes => stdout += bytes.toString());
  child.stderr!.on("data", bytes => stderr += bytes.toString());
  try {
    child.stdin!.end("早于首包的输入 😀");
    const code = await new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), { args, input: "早于首包的输入 😀", privateSpec: "original-value", secret: "fixture-value", modulePath });
  } finally {
    await terminateProcessTree(child);
  }
});

for (const mode of ["empty", "path_only"] as const) {
  test(`Windows owned launch matches direct spawn with ${mode} environment`, { timeout: 15_000 }, async t => {
    if (process.platform !== "win32") return t.skip("Windows Job Object only");
    const targetEnv = mode === "empty" ? {} : { PATH: process.env.PATH ?? "" };
    const args = ["-e", `console.log(JSON.stringify({ systemRoot: process.env.SystemRoot,
      systemDrive: process.env.SystemDrive, modulePath: process.env.PSModulePath,
      privateSpec: process.env.TRYLO_PROCESS_JOB_SPEC, randomBytes: require('node:crypto').randomBytes(8).length }))`];
    const expected = spawnSync(process.execPath, args, { env: targetEnv, encoding: "utf8", windowsHide: true });
    assert.equal(expected.status, 0, expected.stderr);
    const child = spawnOwnedProcess(process.execPath, args, { env: targetEnv,
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    t.after(() => terminateProcessTree(child));
    let stdout = "", stderr = "";
    child.stdout!.on("data", bytes => stdout += bytes.toString());
    child.stderr!.on("data", bytes => stderr += bytes.toString());
    const code = await new Promise((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
    assert.equal(code, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), JSON.parse(expected.stdout));
  });
}

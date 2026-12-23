import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { testScratchPath } from "../../testing/scratch.js";
import { createPtySessionRegistry } from "./pty-session.js";
import { resolvePtyHelper } from "./pty-loader.js";

const quote = (text: string): string => "'" + text.replaceAll("'", "''") + "'";

for (const ending of ["stop", "root_exit"] as const) {
test(`Windows PTY runs a Chinese space path and ${ending} reaps its PowerShell descendant`, { timeout: 25_000 }, async t => {
  if (process.platform !== "win32") return t.skip("Windows ConPTY only");
  const helper = resolvePtyHelper({ override: process.env.TRYLO_PTY_HELPER });
  if (!helper.ok) return t.skip(helper.message);

  const base = testScratchPath("pty-trees");
  mkdirSync(base, { recursive: true });
  const cwd = mkdtempSync(join(base, "目录 with spaces "));
  const script = join(cwd, "持有 文件.cjs");
  writeFileSync(script, `
    const fs = require("node:fs");
    const join = require("node:path").join;
    const handle = fs.openSync(join(__dirname, "运行 锁文件"), "w");
    fs.writeSync(handle, "live");
    const marker = join(__dirname, "就绪.json");
    fs.writeFileSync(marker + ".new", JSON.stringify({ pid: process.pid, cwd: process.cwd() }), "utf8");
    fs.renameSync(marker + ".new", marker);
    console.log("CHILD_PID=" + process.pid);
    setInterval(() => {}, 1000);
  `, "utf8");
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const command = "$ErrorActionPreference = 'Stop'; "
    + `$child = Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${quote('"' + script + '"')} -NoNewWindow -PassThru; `
    + (ending === "stop" ? "$child.WaitForExit(); exit $child.ExitCode"
      : `while (!(Test-Path -LiteralPath ${quote(join(cwd, "就绪.json"))})) { Start-Sleep -Milliseconds 20 }; exit 23`);
  const readyFile = join(cwd, "就绪.json");
  const launcher = join(cwd, "终端 启动.cjs");
  writeFileSync(launcher, `
    const { spawn } = require("node:child_process");
    const child = spawn(${JSON.stringify(powershell)}, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ${JSON.stringify(command)}],
      { cwd: process.cwd(), stdio: "inherit", windowsHide: true });
    child.on("error", error => console.error(error.message));
    child.on("exit", (code, signal) => { console.error("PowerShell ended", code, signal); process.exit(code ?? 1); });
  `, "utf8");
  const registry = createPtySessionRegistry({ helper });
  let pid: number | undefined;
  try {
    const started = await registry.start({
      id: "", argv: [process.execPath, launcher],
      cwd, env: {
        SystemRoot: process.env.SystemRoot ?? "C:\\Windows", PATH: process.env.PATH ?? "",
        USERPROFILE: process.env.USERPROFILE ?? "", TEMP: base, TMP: base,
        PSModuleAnalysisCachePath: join(base, "module-cache"),
      },
      tty: true, rows: 24, cols: 180, maxBufferBytes: 65_536,
    });
    let output = "";
    for (let poll = 0; poll < 20 && !existsSync(readyFile); poll++) {
      const result = await registry.write({ sessionId: started.id, input: "", eof: false, yieldMs: 500 });
      assert.ok(result.ok);
      output += result.read.output;
    }
    assert.ok(existsSync(readyFile), output);
    const ready = JSON.parse(readFileSync(readyFile, "utf8")) as { pid: number; cwd: string };
    pid = ready.pid;
    assert.equal(ready.cwd, cwd);
    if (ending === "stop") {
      const stopped = await registry.stop(started.id);
      assert.ok(stopped.ok && stopped.end.kind === "exited", JSON.stringify(stopped));
    } else {
      for (let poll = 0; poll < 100 && registry.get(started.id)?.status === "running"; poll++) {
        const read = await registry.write({ sessionId: started.id, input: "", eof: false, yieldMs: 100 });
        if (read.ok) output += read.read.output;
        await sleep(25);
      }
      assert.equal(registry.get(started.id)?.exitCode, 23, JSON.stringify({ snapshot: registry.get(started.id), output }));
    }
    assert.throws(() => process.kill(pid!, 0), { code: "ESRCH" });
    rmSync(join(cwd, "运行 锁文件"));
  } finally {
    await registry.shutdown();
    if (pid !== undefined) {
      try { process.kill(pid, 0); process.kill(pid); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  }
});
}

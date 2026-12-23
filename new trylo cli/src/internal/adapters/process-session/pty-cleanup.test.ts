import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createPtySidecarHost } from "./pty-sidecar-host.js";
import { PTY_EVENT, PTY_PROTOCOL_VERSION, encodeJsonFrame } from "./pty-protocol.js";

for (const ending of ["shutdown", "crash"] as const) {
  for (const failure of ["refused", "exception"] as const) {
    test(`PTY ${ending} retains ${failure} tree cleanup as a failure`, async () => {
      const child = new ChildProcess();
      const input = new PassThrough();
      const output = new PassThrough();
      const errors = new PassThrough();
      Object.defineProperty(child, "pid", { value: 12345 });
      child.stdin = input;
      child.stdout = output;
      child.stderr = errors;
      child.kill = () => {
        if (failure === "exception") throw new Error("injected kill refusal");
        return false;
      };
      input.on("data", () => queueMicrotask(() => output.write(encodeJsonFrame(PTY_EVENT.hello, {
        protocol: PTY_PROTOCOL_VERSION, version: "fixture",
      }))));
      let launches = 0;
      const host = createPtySidecarHost({ helperPath: "fixture", now: () => 0,
        treeKill: { platform: "win32", run: async () => undefined },
        spawnHelper: () => {
          launches += 1;
          assert.equal(launches, 1, "cleanup must finish before a replacement is launched");
          return child;
        } });
      await host.ready();

      if (ending === "crash") {
        child.emit("error", new Error("injected pipe failure"));
        await assert.rejects(host.ready(), /pty_cleanup_failed/);
        assert.equal(launches, 1, "a rejected reap retains the old lifetime owner");
      }

      await assert.rejects(host.shutdown(), /pty_cleanup_failed/);
      assert.ok(input.destroyed && output.destroyed && errors.destroyed);
      await assert.rejects(host.shutdown(), /pty_cleanup_failed/, "concurrent or repeated close retains the same outcome");
    });
  }
}

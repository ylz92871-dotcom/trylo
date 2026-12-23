import { testScratchPath } from "../../testing/scratch.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { openCliLibraryHosts } from "./library-host-wiring.js";
import type { CliContext } from "./context.js";

function contextFor(root: string, env: Readonly<Record<string, string>>): CliContext {
  let id = 0;
  return {
    env, homeDir: root, cwd: root, nodeVersion: "v24", stdinIsTty: false, now: () => 100,
    readFile: () => undefined, readDir: () => [], writeFile: () => false,
    isDirectory: name => { try { return statSync(name).isDirectory(); } catch { return false; } },
    readStdin: async () => { throw new Error("unused"); }, readLine: async () => undefined, readSecret: async () => undefined,
    stdout: () => {}, stderr: () => {}, newId: name => `${name}-${++id}`,
  };
}

const configuredMedia = JSON.stringify({
  version: 1, browserFallback: true,
  image: { enabled: true, protocol: "openai-images", endpoint: "https://images.example.test/v1", model: "image-model", apiKey: "fixture-key" },
  video: { enabled: true, protocol: "ark-video", endpoint: "https://video.example.test/api/v3", model: "video-model", apiKey: "fixture-key" },
});

test("library host lists configured image/video tools in the catalog and omits them without configuration", async () => {
  const prefix = testScratchPath("library-host-media-20261223", "media-fixture-");
  mkdirSync(path.dirname(prefix), { recursive: true });
  const root = mkdtempSync(prefix);
  try {
    const query = async (env: Readonly<Record<string, string>>) => {
      const controller = new AbortController();
      const hosts = await openCliLibraryHosts(contextFor(root, { TRYLO_HOME: path.join(root, "profile"), ...env }), {
        workspaceRoot: root, signal: controller.signal,
      });
      try {
        const result = await hosts.tool!.execute(
          { memberId: "personal_agent", scope: root },
          { operation: "query", filter: { limit: 256 } },
          controller.signal,
        ) as { ok: boolean; value?: { items: { id: string }[] } };
        assert.equal(result.ok, true);
        return result.value?.items.map(item => item.id) ?? [];
      } finally {
        await hosts.close?.();
      }
    };

    const withMedia = await query({ TRYLO_MEDIA_CONFIG: configuredMedia });
    assert.equal(withMedia.includes("runtime:image_generate"), true);
    assert.equal(withMedia.includes("runtime:video_generate"), true);
    assert.equal(withMedia.includes("runtime:video_get_result"), true);

    const withoutMedia = await query({});
    assert.equal(withoutMedia.some(id => /image_generate|video_generate|video_get_result/.test(id)), false);
  } finally {
    assert.equal(path.resolve(root).startsWith(prefix), true);
    rmSync(root, { recursive: true, force: true });
  }
});
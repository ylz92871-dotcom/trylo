import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { testScratchPath } from "../../testing/scratch.js";
import { readMediaConfiguration } from "./config.js";
import { createMediaGenerationTools } from "./index.js";

const endpoint = "https://ark.cn-beijing.volces.com/api/plan/v3";
const model = "doubao-seedance-2.0";
function configured(url = endpoint, apiKey = "test-only") {
  return readMediaConfiguration(JSON.stringify({ version: 1, browserFallback: false,
    video: { enabled: true, protocol: "ark-agent-plan", endpoint: url, model, apiKey } }))!;
}
const create = (args: Record<string, string | number | boolean | string[]>) =>
  ({ name: "video_generate", toolCallId: "create", arguments: { prompt: "Fold a crane", ...args } });
const sig = new AbortController().signal;
const scratch = () => mkdtempSync(testScratchPath("video-plan-test-"));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=", "base64");

test("Plan rejects non-plan endpoints even when the same vendor also handles metered requests", () => {
  assert.equal(configured().video?.endpoint, endpoint);
  for (const url of [endpoint.replace("/plan", ""), "https://example.net/api/plan/v3", endpoint + "/x", endpoint + "?x"]) {
    assert.throws(() => configured(url));
  }
});

test("Plan creation, resume, download and replay only authorize the exact task endpoint", async () => {
  const root = scratch();
  writeFileSync(path.join(root, "frame.png"), png);
  const calls: { url: string; auth: string | null; body?: string }[] = [];
  const http: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"),
      ...(typeof init?.body === "string" ? { body: init.body } : {}) });
    if (init?.method === "POST") return Response.json({ id: "task" });
    return String(url).includes("cdn.invalid") ? new Response(Buffer.from([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109]))
      : Response.json({ status: "succeeded", content: { video_url: "https://cdn.invalid/asset.mp4" } });
  };
  const setup = () => createMediaGenerationTools({ configuration: configured(), workspaceRoot: root, fetch: http });
  const started = await setup().execute(create({ first_frame: "frame.png", last_frame: "frame.png", ratio: "9:16",
    seconds: 5, size: "720p", generate_audio: true, path: "bird.mp4" }), sig);
  if (started.outcome !== "result" || typeof started.value.job_id !== "string") assert.fail("missing job");
  const get = { name: "video_get_result", toolCallId: "check", arguments: { job_id: started.value.job_id } };
  for (let i = 0; i < 2; i++) assert.equal((await setup().execute(get, sig)).outcome, "result");
  assert.equal(readFileSync(path.join(root, "bird.mp4")).length, 12);
  const url = endpoint + "/contents/generations/tasks";
  assert.deepEqual(calls.map(c => c.url), [url, url + "/task", "https://cdn.invalid/asset.mp4"]);
  assert.deepEqual(calls.map(c => c.auth), ["Bearer test-only", "Bearer test-only", null]);
  const data = JSON.parse(calls[0]!.body!);
  assert.equal(data.model, model);
  assert.equal(data.resolution, "720p");
  assert.equal(data.duration, 5);
  assert.equal(data.ratio, "9:16");
  assert.equal(data.generate_audio, true);
  assert.deepEqual(data.content.slice(1).map((c: { role: string }) => c.role), ["first_frame", "last_frame"]);
  assert.equal(data.content[1].image_url.url, "data:image/png;base64," + png.toString("base64"));
});

test("invalid roles, bad images, path escapes and aliases are rejected before external submission", async () => {
  const root = scratch(), outside = scratch();
  writeFileSync(path.join(root, "a.png"), "wrong type");
  writeFileSync(path.join(outside, "b.png"), png);
  symlinkSync(outside, path.join(root, "outside"), process.platform === "win32" ? "junction" : "dir");
  let sent = 0;
  const tools = createMediaGenerationTools({ configuration: configured(), workspaceRoot: root,
    fetch: async () => { sent++; return Response.json({ id: "task" }); } });
  const invalid = [create({ last_frame: "b.png" }), create({ first_frame: "a.png" }),
    create({ first_frame: "outside/b.png" }), create({ reference_images: ["../a.png"] }),
    create({ ratio: "2:5" }), create({ first_frame: "a.png", reference_images: ["b.png"] })];
  for (const args of invalid) assert.equal((await tools.execute(args, sig)).outcome, "error");
  assert.equal(sent, 0);
});

test("Plan rejection is actionable without disclosing provider text or resubmitting", async () => {
  let sent = 0;
  const tools = createMediaGenerationTools({ workspaceRoot: scratch(), configuration: configured(),
    fetch: async () => { sent++; return Response.json({ error: { code: "UnsupportedModel", message: "PRIVATE" } }, { status: 404 }); } });
  const outcome = await tools.execute(create({}), sig);
  assert.equal(outcome.outcome === "error" && outcome.code, "ark_plan_video_unavailable");
  assert.doesNotMatch(JSON.stringify(outcome), /PRIVATE|test-only/);
  assert.equal(sent, 1);
});

test("an empty or expired Plan credential fails before transport, and is never borrowed for another service", async () => {
  const root = scratch();
  let attempted = 0;
  const http: typeof fetch = async () => { attempted++; return Response.json({ id: "task" }); };
  const configuration = configured(endpoint, "");
  const { MediaFailure } = await import("./http.js");
  for (const expected of ["ark_plan_key_required", "ark_plan_profile_expired"]) {
    const tools = createMediaGenerationTools({ workspaceRoot: root, configuration, fetch: http, planKey: () => {
      if (expected.endsWith("expired")) throw new MediaFailure(expected);
      return "";
    } });
    const result = await tools.execute(create({}), sig);
    assert.equal(result.outcome === "error" && result.code, expected);
  }
  assert.equal(attempted, 0);
  const normal = { ...configuration, video: { ...configuration.video!, protocol: "ark-video" as const, endpoint: "https://example.net" } };
  let borrowed = false;
  const port = createMediaGenerationTools({ workspaceRoot: root, configuration: normal, fetch: http,
    planKey: () => { borrowed = true; return "private"; } });
  assert.equal((await port.execute(create({ first_frame: "secret.png" }), sig)).outcome, "error");
  assert.equal((await port.execute(create({}), sig)).outcome, "result");
  assert.equal(borrowed, false);
  assert.equal(attempted, 1);
});

test("Plan concept art and ordered reference images use the same lazy key on two explicit routes", async () => {
  const root = scratch(), video = configured(endpoint, "").video!;
  const configuration = readMediaConfiguration(JSON.stringify({ version: 1, browserFallback: false, video,
    image: { ...video, model: "doubao-seedream-5.0-flash" } }))!;
  const requests: { url: string; auth: string | null; body: string }[] = [];
  const port = createMediaGenerationTools({ workspaceRoot: root, configuration, planKey: () => "mock-key",
    fetch: async (url, init) => {
      requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: String(init?.body) });
      return requests.length === 1 ? Response.json({ data: [{ b64_json: png.toString("base64") }] }) : Response.json({ id: "task" });
    } });
  assert.equal((await port.execute({ name: "image_generate", toolCallId: "image", arguments: {
    prompt: "A blue origami bird", path: "bird.png" } }, sig)).outcome, "result");
  const result = await port.execute(create({ reference_images: ["bird.png", "bird.png"], generate_audio: false }), sig);
  assert.equal(result.outcome, "result");
  assert.deepEqual(requests.map(r => r.url), [endpoint + "/images/generations", endpoint + "/contents/generations/tasks"]);
  assert.ok(requests.every(r => r.auth === "Bearer mock-key"));
  const body = JSON.parse(requests[1]!.body);
  assert.deepEqual(body.content.slice(1).map((c: { role: string }) => c.role), ["reference_image", "reference_image"]);
  assert.equal(body.generate_audio, false);
  assert.doesNotMatch(JSON.stringify(result), /mock-key|image\/png|bird\.png/);
});

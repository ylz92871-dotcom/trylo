import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { McpStdioClient, McpToolSpec } from "../../ports/mcp-client.js";
import type { McpServerEntry } from "../../ports/mcp-registry.js";
import type { ProviderEvent, ProviderPort, ProviderRequest } from "../../ports/provider.js";
import { runTurn } from "../../loop/runner.js";
import { wirePorts } from "../../surface/cli/wiring.js";
import { createAllowToolsPermission } from "../../surface/cli/permission.js";
import { createBrokerEngine } from "./broker-engine.js";
import { digest, snapshotRegistry } from "./broker-contract.js";
import { openProgressiveMcpRuntime } from "./progressive.js";
import { openMcpRuntime } from "./index.js";
import { discoveryProvider, INVOKE_SPEC, MCP_SEARCH } from "./discovery-provider.js";

const entry: McpServerEntry = { name: "alpha", transport: "stdio", command: "node", args: [], env: {}, enabled: true };
const spec: McpToolSpec = { serverId: "alpha", serverToolName: "echo", qualifiedName: "mcp__alpha__echo",
    description: "Echo the supplied text", inputSchema: { type: "object", properties: { text: { type: "string" } } },
    annotations: { readOnlyHint: true }, annotationsTrust: "untrusted", needsApproval: true };

function fixture() {
    const state = { opened: 0, closed: 0, calls: 0, crash: false, fail: false, wait: Promise.resolve() };
    const client: McpStdioClient = {
        async connect() {
            state.opened++;
            await state.wait;
            return state.fail ? { ok: false, code: "handshake_timeout", detail: "fixture" }
                : { ok: true, value: { name: "fixture", version: "1", protocolVersion: "2025-03-26", capabilities: {} } };
        },
        async listTools() { return { ok: true, value: [spec] }; },
        async callTool(request) {
            state.calls++;

            if (state.crash)
                return { ok: true, outcome: { outcome: "unknown", code: "mcp_child_crashed", message: "fixture crash" } };

            if (request.arguments.wait === true) {
                await new Promise<void>(resolve => {
                    if (request.signal?.aborted)
                        resolve();
                    else
                        request.signal?.addEventListener("abort", () => resolve(), { once: true });
                });
                return { ok: true, outcome: { outcome: "cancelled" } };
            }

            return { ok: true, outcome: { outcome: "result", value: {}, output: "echo-ok", truncated: false } };
        },
        async listResources() { return { ok: true, value: { resources: [] } }; },
        async listResourceTemplates() { return { ok: true, value: { templates: [] } }; },
        async readResource() { return { ok: true, value: { contents: [] } }; },
        async close() { state.closed++; }, isConnected: () => !state.crash,
        stderrDiagnostics: () => ({ bytes: 0, truncated: false }),
    };

    return { state, client, clientFor: () => ({ ok: true as const, client }) };
}

const scope = { root: "unused-custom-client", scope: "s1", policy: "deny" };

test("deferred MCP calls preserve omitted and explicit deadlines", async () => {
    const f = fixture();
    const deadlines: (number | undefined)[] = [];
    const original = f.client.callTool;
    f.client.callTool = async request => {
        deadlines.push(request.timeoutMs);
        return original(request);
    };
    const runtime = await openProgressiveMcpRuntime({ registry: snapshotRegistry([entry]), cwd: process.cwd(), clientFor: f.clientFor }, scope);
    const signal = new AbortController().signal;

    try {
        assert.equal((await runtime.tools.execute({ name: MCP_SEARCH, toolCallId: "load-deadline", arguments: { server: "alpha" } }, signal)).outcome, "result");
        assert.equal(runtime.tools.snapshot().find(item => item.name === spec.qualifiedName)?.timeoutMs, undefined);
        for (const timeoutMs of [undefined, 120000]) {
            const result = await runtime.tools.execute({ name: spec.qualifiedName, toolCallId: `deadline-${String(timeoutMs)}`,
                arguments: timeoutMs === undefined ? {} : { timeoutMs } }, signal);
            assert.equal(result.outcome, "result");
        }
        assert.deepEqual(deadlines, [undefined, 120000]);
    }
    finally {
        await runtime.close();
    }
});

test("fragment-only generic calls settle once and malformed arguments never become an executable target", async () => {
    for (const raw of [JSON.stringify({ name: spec.qualifiedName, arguments: { text: "hi" } }), "{"]) {
        const provider: ProviderPort = { async *stream() {
                yield { type: "tool_input_start", toolCallId: "c1", name: INVOKE_SPEC.name };
                yield { type: "tool_input_delta", toolCallId: "c1", argumentsText: raw };
                yield { type: "tool_input_end", toolCallId: "c1" };
                if (raw !== "{")
                    yield { type: "tool_call", toolCallId: "c1", name: INVOKE_SPEC.name, arguments: { name: spec.qualifiedName, arguments: { text: "hi" } } };
            } };
        const wrapped = discoveryProvider(provider, () => true);
        const events: ProviderEvent[] = [];

        for await (const event of wrapped.stream({ attemptId: "a1", model: "local", messages: [], tools: [{ name: MCP_SEARCH, description: "search", parameters: {} }] }, new AbortController().signal))
            events.push(event);

        assert.equal(events.length, 1);

        if (raw === "{")
            assert.equal(events[0]?.type, "tool_call_invalid");
        else
            assert.ok(events[0]?.type === "tool_call" && events[0].name === spec.qualifiedName);
    }
});

test("first provider request does not wait for an unrelated MCP handshake", async () => {
    const f = fixture();
    let release = () => { };

    f.state.wait = new Promise<void>(resolve => { release = resolve; });
    const input = { registry: snapshotRegistry([entry]), cwd: process.cwd(), clientFor: f.clientFor };
    // Run this same contract against the former eager runtime to retain red evidence.
    const opening = process.env.TRYLO_TEST_EAGER_BASELINE === "1" ? openMcpRuntime(input) : openProgressiveMcpRuntime(input, scope);
    const early = await Promise.race([opening.then(() => true), setImmediate().then(() => false)]);

    release();
    const runtime = await opening;

    try {
        assert.equal(early, true, "first request is blocked by optional tool startup");
    }
    finally {
        await runtime.close();
    }
});

test("connections are single-flight; a crash is not replayed and failed starts back off", async () => {
    const f = fixture();
    let now = 0;
    const engine = createBrokerEngine({ entries: [entry], cwd: process.cwd(), clientFor: f.clientFor, now: () => now });

    try {
        await Promise.all([engine.ensure("alpha"), engine.ensure("alpha")]);
        assert.equal(f.state.opened, 1);
        const signal = new AbortController().signal;

        assert.equal((await engine.call("alpha", "echo", "stale", {}, 100, signal)).ok, false);
        assert.equal(f.state.calls, 0);
        // The first call was dispatched. Recovery starts on the next call,
        // while discovery can still read the already-mounted tool bindings.
        const callCrash = f.client.callTool;
        f.client.callTool = request => {
            f.state.crash = true;
            return callCrash(request);
        };
        const crashed = await engine.call("alpha", "echo", digest(spec), {}, 100, signal);
        assert.ok(crashed.ok && crashed.outcome.outcome === "unknown");
        assert.equal(f.state.calls, 1);
        await engine.ensure("alpha");
        assert.equal(f.state.opened, 1);

        now = 30001;
        f.state.fail = true;
        const failed = await engine.call("alpha", "echo", digest(spec), {}, 100, signal);
        assert.ok(!failed.ok && failed.code === "handshake_timeout");
        assert.equal(f.state.opened, 2);
        assert.equal(f.state.calls, 1);

        now += 1000;
        f.state.fail = false;
        f.state.crash = false;
        f.client.callTool = callCrash;
        const recovered = await engine.call("alpha", "echo", digest(spec), {}, 100, signal);
        assert.ok(recovered.ok && recovered.outcome.outcome === "result");
        assert.equal(f.state.opened, 3);
        assert.equal(f.state.calls, 2);
    }
    finally {
        await engine.close();
    }
});

test("live schema loading admits exact tools; cancellation reaches the active call", async () => {
    const f = fixture();
    const runtime = await openProgressiveMcpRuntime({ registry: snapshotRegistry([entry]), cwd: process.cwd(), clientFor: f.clientFor }, scope);
    const signal = new AbortController().signal;

    try {
        const denied = await runtime.tools.execute({ name: spec.qualifiedName, toolCallId: "early", arguments: {} }, signal);

        assert.equal(denied.outcome, "error");
        assert.equal(f.state.calls, 0);
        const found = await runtime.tools.execute({ name: MCP_SEARCH, toolCallId: "search", arguments: { server: "alpha", query: "echo" } }, signal);

        assert.equal(found.outcome, "result");
        assert.equal(runtime.toolNames.has(spec.qualifiedName), true);
        assert.equal((await runtime.tools.execute({ name: "mcp_list_resources", toolCallId: "resources", arguments: { server: "alpha" } }, signal)).outcome, "result");
        const pending = runtime.tools.execute({ name: spec.qualifiedName, toolCallId: "call", arguments: { wait: true } }, signal);

        await setImmediate();
        await runtime.tools.cancel("call");
        assert.equal((await pending).outcome, "cancelled");
        assert.equal(f.state.opened, 1);
    }
    finally {
        await runtime.close();
    }
});

test("discovery keeps provider schemas stable and restores canonical history on the wire", async () => {
    const requests: ProviderRequest[] = [];
    const provider: ProviderPort = { async *stream(request) {
            requests.push(request);
            yield { type: "tool_call", toolCallId: "c1", name: INVOKE_SPEC.name, arguments: { name: spec.qualifiedName, arguments: { text: "hi" } } };
        } };
    const wrapped = discoveryProvider(provider, name => name === spec.qualifiedName);
    const base: ProviderRequest = { attemptId: "a1", model: "local", messages: [], tools: [INVOKE_SPEC, { name: MCP_SEARCH, description: "search", parameters: {} }] };
    const events: ProviderEvent[] = [];

    for await (const event of wrapped.stream(base, new AbortController().signal))
        events.push(event);

    assert.ok(events.some(event => event.type === "tool_call" && event.name === spec.qualifiedName));

    for await (const _event of wrapped.stream({ ...base, tools: [...base.tools, { name: spec.qualifiedName, description: spec.description, parameters: spec.inputSchema }],
        messages: [{ role: "assistant", content: "", toolCalls: [{ toolCallId: "old", name: spec.qualifiedName, arguments: { text: "old" } }] }] }, new AbortController().signal)) { /* Drain. */ }

    assert.deepEqual(requests[0]?.tools, requests[1]?.tools);
    assert.equal(requests[1]?.messages[0]?.toolCalls?.[0]?.name, INVOKE_SPEC.name);
});

test("an unloaded MCP call can rediscover its schema and retry with the same grant", async () => {
    const f = fixture();
    const runtime = await openProgressiveMcpRuntime({ registry: snapshotRegistry([entry]), cwd: process.cwd(), clientFor: f.clientFor }, scope);
    const permission = createAllowToolsPermission(new Set([spec.qualifiedName]));
    const wiring = wirePorts({ providerId: "fixture", model: "local", endpoint: "", apiKey: undefined,
        workspaceRoot: process.cwd(), permission, mcp: { tools: runtime.tools, toolNames: runtime.toolNames } });
    if ("code" in wiring)
        throw new Error("wiring failed");

    let staleResult: { text: string; calls: number } | undefined;
    const provider: ProviderPort = { async *stream(request) {
            const replies = request.messages.filter(message => message.role === "tool");
            yield { type: "stream_start", providerId: "local", model: "local", warnings: [] };
            if (replies.length === 1) {
                staleResult = { text: replies[0]!.content, calls: f.state.calls };
                yield { type: "tool_call", toolCallId: "search", name: MCP_SEARCH, arguments: { server: "alpha" } };
            }
            else if (replies.length === 0 || replies.length === 2) {
                yield { type: "tool_call", toolCallId: replies.length === 0 ? "stale" : "retry", name: INVOKE_SPEC.name,
                    arguments: { name: spec.qualifiedName, arguments: { text: "hi" } } };
            }
            yield { type: "finish", reason: replies.length < 3 ? "tool_calls" : "stop", rawReason: "stop", requiresFollowUp: replies.length < 3 };
        } };

    try {
        const result = await runTurn({ ...wiring.ports, provider: runtime.wrapProvider!(provider) },
            { sessionId: "s1", turnId: "resumed", correlationId: "c1", text: "continue" });
        assert.ok(staleResult);
        assert.match(staleResult.text, /schema_not_loaded.*mcp_search_tools/);
        assert.doesNotMatch(staleResult.text, /permission_denied/);
        assert.equal(staleResult.calls, 0);
        assert.equal(result.state.terminalReason, "completed");
        assert.equal(f.state.calls, 1);
        assert.ok(result.transcript.some(item => item.kind === "tool_result" && item.toolCallId === "retry" && item.outcome === "succeeded"));
    }
    finally {
        await runtime.close();
    }
});

for (const scenario of [
    { title: "loads the exact current schema and dispatches under the current grant", mounted: true, historicalName: spec.qualifiedName, allow: true, result: "succeeded" },
    { title: "still requires permission for the exact tool", mounted: true, historicalName: spec.qualifiedName, allow: false, result: "permission_denied" },
    { title: "does not load a historical tool from an unmounted server", mounted: false, historicalName: spec.qualifiedName, allow: true, result: "schema_not_loaded" },
    { title: "does not treat generic bridge history as a canonical call", mounted: true, historicalName: INVOKE_SPEC.name, allow: true, result: "schema_not_loaded" },
]) {
    test(`resumed MCP history ${scenario.title}`, async () => {
        const f = fixture();
        const executed: unknown[] = [];
        const callTool = f.client.callTool;
        f.client.callTool = request => {
            executed.push(request.arguments);
            return callTool(request);
        };
        const runtime = await openProgressiveMcpRuntime({
            registry: snapshotRegistry([scenario.mounted ? entry : { ...entry, name: "beta" }]),
            cwd: process.cwd(), clientFor: f.clientFor,
        }, scope);
        const permission = createAllowToolsPermission(new Set([scenario.allow ? spec.qualifiedName : INVOKE_SPEC.name]));
        const wiring = wirePorts({ providerId: "fixture", model: "local", endpoint: "", apiKey: undefined,
            workspaceRoot: process.cwd(), permission, mcp: { tools: runtime.tools, toolNames: runtime.toolNames } });
        if ("code" in wiring)
            throw new Error("wiring failed");

        const argumentsNow = { text: "new invocation" };
        const argumentsBefore = { legacy: "from history" };
        const provider: ProviderPort = { async *stream(request) {
                const first = request.messages.some(message => message.toolCallId === "previous")
                    && !request.messages.some(message => message.toolCallId === "resumed-call");
                yield { type: "stream_start", providerId: "local", model: "local", warnings: [] };
                if (first) {
                    assert.equal(f.state.opened, 0, "history alone must not connect to the server");
                    yield { type: "tool_call", toolCallId: "resumed-call", name: INVOKE_SPEC.name,
                        arguments: { name: spec.qualifiedName, arguments: argumentsNow } };
                }
                yield { type: "finish", reason: first ? "tool_calls" : "stop", rawReason: "stop", requiresFollowUp: first };
            } };

        try {
            const result = await runTurn({ ...wiring.ports, provider: runtime.wrapProvider!(provider) },
                { sessionId: "s1", turnId: "resumed", correlationId: "c1", text: "continue", resumedTranscript: [
                    { kind: "tool_call", sequence: 0, toolCallId: "previous", name: scenario.historicalName,
                        arguments: scenario.historicalName === INVOKE_SPEC.name ? { name: spec.qualifiedName, arguments: argumentsBefore } : argumentsBefore },
                    { kind: "tool_result", sequence: 1, toolCallId: "previous", name: scenario.historicalName, output: "previous", outcome: "succeeded", truncated: false },
                ] });
            assert.equal(result.state.terminalReason, "completed");
            const settled = result.transcript.find(item => item.kind === "tool_result" && item.toolCallId === "resumed-call");
            assert.ok(settled?.kind === "tool_result");
            if (scenario.result === "succeeded") {
                assert.equal(settled.outcome, "succeeded", settled.output);
                assert.deepEqual(executed, [argumentsNow]);
            }
            else {
                assert.equal(settled.outcome, "failed");
                assert.ok(settled.output.includes(scenario.result), settled.output);
                assert.deepEqual(executed, []);
            }
            const shouldLoad = scenario.result !== "schema_not_loaded";
            assert.equal(f.state.opened, shouldLoad ? 1 : 0);
            assert.deepEqual(runtime.tools.snapshot().find(item => item.name === spec.qualifiedName)?.parameters,
                shouldLoad ? spec.inputSchema : undefined);
        }
        finally {
            await runtime.close();
        }
    });
}

test("generic MCP invocation still asks permission for the original tool", async () => {
    for (const allow of [false, true]) {
        const f = fixture();
        const runtime = await openProgressiveMcpRuntime({ registry: snapshotRegistry([entry]), cwd: process.cwd(), clientFor: f.clientFor }, scope);
        const permission = createAllowToolsPermission(new Set(allow ? [spec.qualifiedName] : [INVOKE_SPEC.name]));
        const wiring = wirePorts({ providerId: "fixture", model: "local", endpoint: "", apiKey: undefined, workspaceRoot: process.cwd(), permission,
            mcp: { tools: runtime.tools, toolNames: runtime.toolNames } });

        assert.ok(!("code" in wiring));

        if ("code" in wiring)
            throw new Error("wiring failed");

        const provider: ProviderPort = { async *stream(request) {
                const count = request.messages.filter(message => message.role === "tool").length;
                yield { type: "stream_start", providerId: "local", model: "local", warnings: [] };
                if (count < 2)
                    yield { type: "tool_call", toolCallId: `c${count}`, name: count === 0 ? MCP_SEARCH : INVOKE_SPEC.name,
                        arguments: count === 0 ? { server: "alpha", query: "echo" } : { name: spec.qualifiedName, arguments: { text: "hi" } } };
                yield { type: "finish", reason: count < 2 ? "tool_calls" : "stop", rawReason: "stop", requiresFollowUp: count < 2 };
            } };

        try {
            const result = await runTurn({ ...wiring.ports, provider: runtime.wrapProvider!(provider) }, { sessionId: "s1", turnId: "t1", correlationId: "c1", text: "echo" });
            assert.equal(f.state.calls, allow ? 1 : 0);
            assert.equal(result.state.terminalReason, "completed");
            const settled = result.transcript.filter(item => item.kind === "tool_result" && item.toolCallId === "c1");
            assert.equal(settled.length, 1);
            assert.ok(settled[0]?.kind === "tool_result");
            assert.equal(settled[0].outcome, allow ? "succeeded" : "failed");
            if (!allow) assert.match(settled[0].output, /permission_denied/);
            assert.ok(result.transcript.some(item => item.kind === "tool_call" && item.name === spec.qualifiedName));
        }
        finally {
            await runtime.close();
        }
    }
});

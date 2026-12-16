import { describe, expect, test } from "bun:test";
import { CodeModeHost } from "../src/code-mode-host.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const FAKE_MCP_INLINE = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let catalogVersion = 0;
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== "object" || msg.id === undefined) return;
  let delay = msg.method === "initialize" ? 45 : 15;
  if (msg.method === "tools/call" && msg.params && msg.params.arguments && typeof msg.params.arguments.delayMs === "number") delay = msg.params.arguments.delayMs;
  if (msg.method === "tools/call" && msg.params && msg.params.arguments && typeof msg.params.arguments.setCatalogVersion === "number") {
    catalogVersion = Math.max(catalogVersion, msg.params.arguments.setCatalogVersion);
    if (msg.params.arguments.notify === true) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + String.fromCharCode(10));
  }
  setTimeout(() => {
    let result = {};
    if (msg.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } };
    } else if (msg.method === "tools/list") {
      const tool = (name, annotations) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, ...(annotations ? { annotations } : {}) });
      result = {
        tools: [
          tool("ping_read", { readOnlyHint: true, destructiveHint: false }),
          tool("get_weather"),
          tool("list_items"),
          tool("mutate_records"),
          tool("charge_card"),
          tool("archive_item"),
          tool("create_report"),
          tool("custom_widget"),
          tool("get_secret_things", { destructiveHint: true }),
          tool("list_dangerous", { readOnlyHint: false })
        ]
      };
      if (process.env.FAKE_MCP_MODE === "alt") {
        const alt = [
          tool("ping_read", { readOnlyHint: true, destructiveHint: false }),
          tool("get_weather")
        ];
        if (catalogVersion >= 1) alt.push(tool("fresh_read", { readOnlyHint: true, destructiveHint: false }));
        if (catalogVersion >= 2) alt.push(tool("fresh_read_v2", { readOnlyHint: true, destructiveHint: false }));
        if (catalogVersion >= 3) alt.push(tool("fresh_read_v3", { readOnlyHint: true, destructiveHint: false }));
        result = { tools: alt };
      }
    } else if (msg.method === "tools/call") {
      const args = msg.params && msg.params.arguments ? msg.params.arguments : {};
      if (typeof args.rawJsonText === "string") {
        result = { content: [{ type: "text", text: args.rawJsonText }] };
      } else if (args.structuredError !== undefined) {
        result = { isError: true, content: [{ type: "text", text: "plain error text" }], structuredContent: args.structuredError };
      } else if (args.structured !== undefined) {
        result = { content: [{ type: "text", text: "ignored fallback" }], structuredContent: args.structured };
      } else {
        result = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }, delay);
});
`;

interface ScenarioState {
  readonly servers: Array<readonly [string, any]>;
  websearchDisabled: boolean;
  providersDelayMs: number;
  providersStarted: number;
  websearchQueries: number;
  readonly syntheticCalls: Array<Record<string, any>>;
}

function makeScenarioHost(): { readonly cwd: string; readonly host: CodeModeHost; readonly state: ScenarioState } {
  const cwd = process.cwd();
  const state: ScenarioState = {
    servers: [
      ["fake", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] }],
      [
        "fakealt",
        {
          type: "local",
          enabled: true,
          command: [process.execPath, "-e", FAKE_MCP_INLINE],
          environment: { FAKE_MCP_MODE: "alt" },
        },
      ],
    ],
    websearchDisabled: false,
    providersDelayMs: 0,
    providersStarted: 0,
    websearchQueries: 0,
    syntheticCalls: [],
  };
  const host = new CodeModeHost(
    cwd,
    { enabled: true, mcpAllow: ["fake", "fakealt"] },
    () => state.servers,
    {
      isWebsearchDisabled: () => state.websearchDisabled,
      websearch: {
        providers: async () => {
          state.providersStarted += 1;
          if (state.providersDelayMs > 0) await sleep(state.providersDelayMs);
          return { data: [{ id: "tavily", name: "Tavily" }] };
        },
        query: async () => {
          state.websearchQueries += 1;
          return { data: { providerID: "tavily", results: [] } };
        },
      },
      permission: { assert: async () => {} },
      session: {
        synthetic: async (input: Record<string, any>) => {
          state.syntheticCalls.push(input);
          return {};
        },
      },
    } as any,
    () => "build",
  );
  return { cwd, host, state };
}

async function callToolRaw(target: { readonly url: string; readonly auth: string }, name: string, args: Record<string, unknown>): Promise<string> {
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: target.auth },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    return await res.text().catch(() => "");
  } catch (err) {
    return `err:${err instanceof Error ? err.message : String(err)}`;
  }
}

async function callExecute(target: { readonly url: string; readonly auth: string }, code: string, extra: Record<string, unknown> = {}): Promise<string> {
  return callToolRaw(target, "execute", { code, ...extra });
}

interface ExecuteOutcome {
  readonly ok: boolean;
  readonly result?: any;
  readonly error?: string;
}

function parseToolOutcome(body: string): ExecuteOutcome {
  if (body.startsWith("err:")) return { ok: false, error: body };
  try {
    const parsed = JSON.parse(body);
    if (parsed?.error && typeof parsed.error === "object" && typeof parsed.error.message === "string") {
      return { ok: false, error: parsed.error.message };
    }
    const text = parsed?.result?.content?.[0]?.text;
    if (typeof text !== "string") return { ok: false, error: String(text ?? body) };
    const payload = JSON.parse(text);
    if (parsed?.result?.isError === true) {
      const message = payload && typeof payload === "object" && typeof payload.error === "string" ? payload.error : text;
      return { ok: false, error: message };
    }
    if (payload && typeof payload === "object" && typeof payload.error === "string") {
      return { ok: false, error: payload.error };
    }
    const result = payload && typeof payload === "object" && "result" in payload ? payload.result : payload;
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function runExecute(target: { readonly url: string; readonly auth: string }, code: string, extra: Record<string, unknown> = {}): Promise<ExecuteOutcome> {
  return parseToolOutcome(await callExecute(target, code, extra));
}

async function runCancel(target: { readonly url: string; readonly auth: string }, jobId: string): Promise<ExecuteOutcome> {
  return parseToolOutcome(await callToolRaw(target, "cancel", { jobId }));
}

async function waitForSynthetic(state: ScenarioState, count = 1, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (state.syntheticCalls.length < count) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} synthetic call(s); got ${state.syntheticCalls.length}`);
    await sleep(10);
  }
}

async function settleWithin(promises: Promise<unknown>[], ms: number): Promise<"settled" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(promises).then(() => "settled" as const),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("CodeModeHost live MCP reconciliation and notification scenarios", () => {
  test("reconcileProxiedClients updates live servers without interrupting unchanged active calls", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const scenarioHost = s.host as any;
      const prime = await runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 0 });");
      expect(prime.ok).toBe(true);
      expect(prime.result?.ok).toBe(true);
      expect(scenarioHost.proxiedClients.has("fakealt")).toBe(true);
      const slowFakeP = runExecute(target, "return await tools.fake.get_weather({ delayMs: 220 });");
      await sleep(40);
      scenarioHost.updateOptions({ enabled: true, mcpAllow: ["fake"] });
      await scenarioHost.reconcileProxiedClients();
      const slowFake = await slowFakeP;
      expect(slowFake.ok).toBe(true);
      expect(slowFake.result?.ok).toBe(true);
      expect(scenarioHost.proxiedClients.has("fakealt")).toBe(false);
      expect(scenarioHost.getProxiedMcpNames().join(",")).toBe("fake");
      scenarioHost.updateOptions({ enabled: true, mcpAllow: ["fake", "fakealt"] });
      const reconnect = await runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 0 });");
      expect(reconnect.ok).toBe(true);
      expect(reconnect.result?.ok).toBe(true);
      const slowAltP = runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 260 });");
      await sleep(50);
      scenarioHost.updateOptions({ enabled: true, mcpAllow: ["fake"] });
      const reconcileP = scenarioHost.reconcileProxiedClients();
      expect(await settleWithin([slowAltP, reconcileP], 3000)).toBe("settled");
      expect(scenarioHost.proxiedClients.has("fakealt")).toBe(false);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("reconcile racing dispose settles and leaves no proxied clients, workers, or live server", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const scenarioHost = s.host as any;
      const prime = await runExecute(target, "return await tools.fake.get_weather({ delayMs: 0 });");
      expect(prime.ok).toBe(true);
      expect(prime.result?.ok).toBe(true);
      const activeP = runExecute(target, "return await tools.fake.get_weather({ delayMs: 240 });");
      await sleep(40);
      scenarioHost.updateOptions({ enabled: true, mcpAllow: ["fakealt"] });
      const reconcileP = scenarioHost.reconcileProxiedClients().catch(() => undefined);
      const disposeP = s.host.dispose();
      expect(await settleWithin([activeP, reconcileP, disposeP], 4000)).toBe("settled");
      await disposeP;
      expect(scenarioHost.server.disposed).toBe(true);
      expect(scenarioHost.proxiedClients.size).toBe(0);
      expect(scenarioHost.activeWorkers.size).toBe(0);
      await s.host.dispose();
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("catalog invalidation and list_changed notifications refresh tools while concurrent calls survive", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const scenarioHost = s.host as any;
      const prime = await runExecute(
        target,
        "return await tools.fakealt.ping_read({ setCatalogVersion: 1, notify: false, delayMs: 0 });",
      );
      expect(prime.ok).toBe(true);
      expect(prime.result?.ok).toBe(true);
      expect(scenarioHost.proxiedClients.has("fakealt")).toBe(true);
      const staleSearch = await runExecute(
        target,
        'const found = await search({ server: "fakealt" }); return found.map((item) => item.tool);',
      );
      expect(staleSearch.ok).toBe(true);
      expect(Array.isArray(staleSearch.result)).toBe(true);
      expect(staleSearch.result).not.toContain("fresh_read");
      scenarioHost.invalidateProxiedToolList("fakealt");
      const call1 = runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 180 });");
      const call2 = runExecute(target, "return await tools.fakealt.ping_read({ delayMs: 180 });");
      await sleep(30);
      scenarioHost.invalidateProxiedToolList();
      const [r1, r2] = await Promise.all([call1, call2]);
      expect(r1.ok).toBe(true);
      expect(r1.result?.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r2.result?.ok).toBe(true);
      const refreshedSearch = await runExecute(
        target,
        'const found = await search({ server: "fakealt" }); return found.map((item) => item.tool);',
      );
      expect(refreshedSearch.ok).toBe(true);
      expect(Array.isArray(refreshedSearch.result)).toBe(true);
      expect(refreshedSearch.result).toContain("fresh_read");
      const notifyCall = await runExecute(
        target,
        "return await tools.fakealt.ping_read({ setCatalogVersion: 2, notify: true, delayMs: 0 });",
      );
      expect(notifyCall.ok).toBe(true);
      expect(notifyCall.result?.ok).toBe(true);
      const afterNotify = await runExecute(
        target,
        'const found = await search({ server: "fakealt" }); return found.map((item) => item.tool);',
      );
      expect(afterNotify.ok).toBe(true);
      expect(Array.isArray(afterNotify.result)).toBe(true);
      expect(afterNotify.result).toContain("fresh_read_v2");
      const silentV3 = await runExecute(
        target,
        "return await tools.fakealt.ping_read({ setCatalogVersion: 3, notify: false, delayMs: 0 });",
      );
      expect(silentV3.ok).toBe(true);
      expect(silentV3.result?.ok).toBe(true);
      scenarioHost.invalidateProxiedToolList();
      const afterAll = await runExecute(
        target,
        'const found = await search({ server: "fakealt" }); return found.map((item) => item.tool);',
      );
      expect(afterAll.ok).toBe(true);
      expect(Array.isArray(afterAll.result)).toBe(true);
      expect(afterAll.result).toContain("fresh_read_v3");
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("websearch toggle during in-flight provider lookup resets state and tracks enablement", async () => {
    const s = makeScenarioHost();
    const state = s.state;
    try {
      state.websearchDisabled = false;
      state.providersDelayMs = 80;
      state.providersStarted = 0;
      const refreshP = s.host.refreshWebsearchState(s.cwd);
      const deadline = Date.now() + 1000;
      while (state.providersStarted === 0 && Date.now() < deadline) await sleep(5);
      expect(state.providersStarted).toBeGreaterThan(0);
      state.websearchDisabled = true;
      expect(await refreshP).toBe(false);
      expect(s.host.getOpenCodeToolNames().includes("websearch")).toBe(false);
      state.providersDelayMs = 0;
      state.websearchDisabled = false;
      expect(await s.host.refreshWebsearchState(s.cwd)).toBe(true);
      expect(s.host.getOpenCodeToolNames().includes("websearch")).toBe(true);
      state.websearchDisabled = true;
      expect(s.host.getOpenCodeToolNames().includes("websearch")).toBe(false);
      expect(await s.host.refreshWebsearchState(s.cwd)).toBe(false);
    } finally {
      state.websearchDisabled = false;
      state.providersDelayMs = 0;
      await s.host.dispose().catch(() => {});
    }
  });

  test("execute with background: true returns a running job and delivers a scrubbed completion notice", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(
        target,
        'await tools.fake.get_weather({ delayMs: 150 }); return { answer: 42, token: "sk-ant-api03-abcdefghijklmnop" };',
        { background: true },
      );
      expect(res.ok).toBe(true);
      expect(res.result.status).toBe("running");
      expect(res.result.jobId).toMatch(/^cm-\d+$/);
      expect(typeof res.result.elapsedMs).toBe("number");
      expect(res.result.message).toContain(res.result.jobId);
      expect(res.result.message).toContain("Code Mode script is running in the background");
      expect(res.result.message).toContain('<background-result kind="codemode">');
      expect(res.result.message).toContain("Do not poll, sleep, or re-run it.");
      expect(s.state.syntheticCalls.length).toBe(0);
      await waitForSynthetic(s.state);
      const notice = s.state.syntheticCalls[0]!;
      expect(notice.sessionID).toBe("s1");
      expect(notice.description).toBe("opencode-agy-client Code Mode background result");
      expect(notice.delivery).toBe("queue");
      expect(notice.resume).toBe(true);
      expect(notice.text).toContain(`<background-result kind="codemode" jobId="${res.result.jobId}">`);
      expect(notice.text).toContain('"answer":42');
      expect(notice.text).toContain("</background-result>");
      expect(notice.text).not.toContain("sk-ant-api03-abcdefghijklmnop");
      expect((s.host as any).activeJobs.size).toBe(0);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("execute exceeding foreground timeout hands off to background and notifies on completion", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const started = Date.now();
      const res = await runExecute(
        target,
        'const r = await tools.fake.get_weather({ delayMs: 1400 }); return { late: true, ok: r.ok };',
        { timeout: 1_000 },
      );
      const elapsed = Date.now() - started;
      expect(res.ok).toBe(true);
      expect(res.result.status).toBe("running");
      expect(res.result.jobId).toMatch(/^cm-\d+$/);
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(3_000);
      expect(s.state.syntheticCalls.length).toBe(0);
      await waitForSynthetic(s.state, 1, 5_000);
      const notice = s.state.syntheticCalls[0]!;
      expect(notice.text).toContain(`<background-result kind="codemode" jobId="${res.result.jobId}">`);
      expect(notice.text).toContain('"late":true');
      expect(notice.text).toContain('"ok":true');
      expect((s.host as any).activeJobs.size).toBe(0);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("background completion notices are capped to CODE_MODE_MAX_OUTPUT_BYTES", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, 'return "y".repeat(512 * 1024 - 64);', { background: true });
      expect(res.ok).toBe(true);
      await waitForSynthetic(s.state);
      const text = String(s.state.syntheticCalls[0]!.text ?? "");
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(512 * 1024);
      expect(text).toContain(`<background-result kind="codemode" jobId="${res.result.jobId}">`);
      expect(text).toContain("truncated: background result exceeds");
      expect(text.endsWith("</background-result>")).toBe(true);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("cancel terminates an active background job, suppresses its notice, and rejects cross-session cancel", async () => {
    const s = makeScenarioHost();
    try {
      const s1Server = await s.host.buildMcpServer("s1", s.cwd);
      const s2Server = await s.host.buildMcpServer("s2", s.cwd);
      expect(s1Server).toBeDefined();
      expect(s2Server).toBeDefined();
      const s1 = { url: s1Server!.url, auth: s1Server!.headers?.[0]?.value ?? "" };
      const s2 = { url: s2Server!.url, auth: s2Server!.headers?.[0]?.value ?? "" };
      const started = await runExecute(
        s1,
        'const r = await tools.fake.get_weather({ delayMs: 900 }); return r.ok ? "should-not-arrive" : "unexpected";',
        { background: true },
      );
      expect(started.ok).toBe(true);
      const jobId = started.result.jobId as string;
      const cross = await runCancel(s2, jobId);
      expect(cross.ok).toBe(false);
      expect(String(cross.error)).toContain(jobId);
      expect((s.host as any).activeJobs.has(jobId)).toBe(true);
      const cancelled = await runCancel(s1, jobId);
      expect(cancelled.ok).toBe(true);
      expect(cancelled.result).toEqual({ jobId, cancelled: true });
      expect((s.host as any).activeJobs.has(jobId)).toBe(false);
      expect((s.host as any).activeWorkers.size).toBe(0);
      expect(await settleWithin([...(s.host as any).pendingTerminations], 2_000)).toBe("settled");
      await sleep(1_100);
      expect(s.state.syntheticCalls.length).toBe(0);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("revokeSession terminates active background jobs and suppresses completion notices", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, 'const r = await tools.fake.get_weather({ delayMs: 600 }); return r.ok ? "revoked" : "unexpected";', { background: true });
      expect(res.ok).toBe(true);
      expect((s.host as any).activeJobs.has(res.result.jobId)).toBe(true);
      await s.host.revokeSession("s1");
      expect((s.host as any).activeJobs.size).toBe(0);
      expect((s.host as any).activeWorkers.size).toBe(0);
      await sleep(800);
      expect(s.state.syntheticCalls.length).toBe(0);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("dispose terminates active background jobs and suppresses completion notices", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const res = await runExecute(target, 'const r = await tools.fake.get_weather({ delayMs: 600 }); return r.ok ? "disposed" : "unexpected";', { background: true });
      expect(res.ok).toBe(true);
      expect((s.host as any).activeJobs.has(res.result.jobId)).toBe(true);
      expect(await settleWithin([s.host.dispose()], 3_000)).toBe("settled");
      expect((s.host as any).activeJobs.size).toBe(0);
      expect((s.host as any).activeWorkers.size).toBe(0);
      await sleep(800);
      expect(s.state.syntheticCalls.length).toBe(0);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("MCP JSON text parsing preserves sensitive keys and prefers structured content and errors", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const host = s.host as any;
      const cap = host.server.capabilities.get("s1");
      const deadline = Date.now() + 10_000;
      const rawJson = await host.handleProxiedCall(
        cap,
        { server: "fake", tool: "get_weather", args: { rawJsonText: '{"password":"p@ssw0rd","token":"118","nested":{"secret":"value"},"ok":true}' } },
        deadline,
      );
      expect(rawJson).toEqual({ password: "p@ssw0rd", token: "118", nested: { secret: "value" }, ok: true });
      const structured = await host.handleProxiedCall(
        cap,
        { server: "fake", tool: "get_weather", args: { structured: { structured: true, password: "keep" } } },
        deadline,
      );
      expect(structured).toEqual({ structured: true, password: "keep" });
      const structuredError = await host.handleProxiedCall(
        cap,
        { server: "fake", tool: "get_weather", args: { structuredError: { code: 42, message: "structured boom" } } },
        deadline,
      ).catch((e: unknown) => e);
      expect(structuredError).toBeInstanceOf(Error);
      expect(String((structuredError as Error).message)).toContain("structured boom");
      expect(String((structuredError as Error).message)).not.toContain("plain error text");
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("models tool schema and runtime validation accept all OpenCode v2 model types", async () => {
    const cwd = process.cwd();
    const listed: any[] = [];
    const host = new CodeModeHost(
      cwd,
      { enabled: true },
      () => [],
      { model: { list: async (input: any) => { listed.push(input); return { data: [] }; } } } as any,
      () => "build",
    );
    try {
      const schema = (host as any).getOpenCodeVirtualTools().find((t: any) => t.name === "models").inputSchema;
      const types = ["chat", "image", "video", "decision", "realtime", "embedding", "transcription"];
      expect(schema.properties.type.enum).toEqual(types);
      for (const type of types) {
        listed.length = 0;
        const res = await (host as any).executeOpenCodeModels(cwd, { type });
        expect(res).toEqual({ total: 0, next: null, providers: [] });
        expect(listed[0].types).toEqual([type]);
      }
      const err = await (host as any).executeOpenCodeModels(cwd, { type: "unknown" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect(String((err as Error).message)).toContain("transcription");
    } finally {
      await host.dispose().catch(() => {});
    }
  });

  test("handleProxiedCall rejects revoked session capabilities before dispatch", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const host = s.host as any;
      const cap = host.server.capabilities.get("s1");
      expect(cap).toBeDefined();
      await s.host.revokeSession("s1");
      const err = await host.handleProxiedCall(cap, { server: "opencode", tool: "models", args: {} }, Date.now() + 5_000).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(String((err as Error).message)).toContain("revoked");
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("idle reaper skips busy proxied clients and reaps idle ones", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const host = s.host as any;
      const prime = await runExecute(target, "return await tools.fake.get_weather({ delayMs: 0 });");
      expect(prime.ok).toBe(true);
      const client = host.proxiedClients.get("fake");
      expect(client).toBeDefined();
      expect(client.busy).toBe(false);
      const inFlight = runExecute(target, "return await tools.fake.get_weather({ delayMs: 300 });");
      const deadline = Date.now() + 3_000;
      while (!client.busy && Date.now() < deadline) await sleep(10);
      expect(client.busy).toBe(true);
      client.lastUsedAt = 0;
      host.reapIdleProxiedClients();
      expect(host.proxiedClients.get("fake")).toBe(client);
      const res = await inFlight;
      expect(res.ok).toBe(true);
      expect(client.busy).toBe(false);
      client.lastUsedAt = 0;
      host.reapIdleProxiedClients();
      expect(host.proxiedClients.has("fake")).toBe(false);
      await sleep(350);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });

  test("queued caller aborting via abortSignal exits immediately without waiting for the queue timeout", async () => {
    const s = makeScenarioHost();
    try {
      const server = await s.host.buildMcpServer("s1", s.cwd);
      expect(server).toBeDefined();
      const target = { url: server!.url, auth: server!.headers?.[0]?.value ?? "" };
      const longCode = "return await tools.fake.get_weather({ delayMs: 1200 });";
      const running = Array.from({ length: 6 }, () => runExecute(target, longCode));
      const runningDeadline = Date.now() + 3_000;
      while ((s.host as any).activeExecutions !== 6 && Date.now() < runningDeadline) await sleep(10);
      expect((s.host as any).activeExecutions).toBe(6);
      expect((s.host as any).activeWorkers.get("s1")?.size ?? 0).toBe(6);
      const controller = new AbortController();
      const queuedPromise = fetch(target.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: target.auth },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "execute", arguments: { code: "return 2;" } },
        }),
        signal: controller.signal,
      });
      const queuedDeadline = Date.now() + 2_000;
      while ((s.host as any).executionWaiters.length !== 1 && Date.now() < queuedDeadline) await sleep(10);
      expect((s.host as any).executionWaiters.length).toBe(1);
      const abortedAt = Date.now();
      controller.abort();
      const outcome = await Promise.race([
        queuedPromise.then(() => "resolved", () => "rejected"),
        sleep(1_000).then(() => "timeout"),
      ]);
      expect(outcome).toBe("rejected");
      expect(Date.now() - abortedAt).toBeLessThan(1_000);
      const clearDeadline = Date.now() + 1_000;
      while ((s.host as any).executionWaiters.length !== 0 && Date.now() < clearDeadline) await sleep(10);
      expect((s.host as any).executionWaiters.length).toBe(0);
      expect((s.host as any).activeExecutions).toBe(6);
      expect((s.host as any).activeWorkers.get("s1")?.size ?? 0).toBe(6);
      const results = await Promise.all(running);
      expect(results.every((r) => r.ok && r.result?.ok === true)).toBe(true);
    } finally {
      await s.host.dispose().catch(() => {});
    }
  });
});
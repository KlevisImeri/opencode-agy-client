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
      result = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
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
    } as any,
    () => "build",
  );
  return { cwd, host, state };
}

async function callExecute(target: { readonly url: string; readonly auth: string }, code: string): Promise<string> {
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: target.auth },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "execute", arguments: { code } },
      }),
    });
    return await res.text().catch(() => "");
  } catch (err) {
    return `err:${err instanceof Error ? err.message : String(err)}`;
  }
}

interface ExecuteOutcome {
  readonly ok: boolean;
  readonly result?: any;
  readonly error?: string;
}

async function runExecute(target: { readonly url: string; readonly auth: string }, code: string): Promise<ExecuteOutcome> {
  const body = await callExecute(target, code);
  if (body.startsWith("err:")) return { ok: false, error: body };
  try {
    const parsed = JSON.parse(body);
    const text = parsed?.result?.content?.[0]?.text;
    if (parsed?.result?.isError === true || typeof text !== "string") {
      return { ok: false, error: String(text ?? body) };
    }
    const payload = JSON.parse(text);
    if (payload && typeof payload === "object" && typeof payload.error === "string") {
      return { ok: false, error: payload.error };
    }
    const result = payload && typeof payload === "object" && "result" in payload ? payload.result : payload;
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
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
});
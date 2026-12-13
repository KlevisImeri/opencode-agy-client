import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { CodeModeHost } from "../src/code-mode-host.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const FAKE_MCP_INLINE = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || typeof msg !== "object" || msg.id === undefined) return;
  const delay = msg.method === "initialize" ? 45 : 15;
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
    } else if (msg.method === "tools/call") {
      result = { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }, delay);
});
`;

const ALLOWED_PROXIED_TOOLS = ["get_weather", "list_items", "ping_read"];

interface App {
  readonly host: CodeModeHost;
  readonly cwd: string;
  serverInfo: { readonly url: string; readonly auth: string } | null;
  disposedFinished: boolean;
  spawnedDuringDispose: boolean;
  workerSpawnedForRevoked: boolean;
  leakedProxiedClients: number;
  readonly state: { revokeOnWebsearchPermission: boolean; websearchQueries: number };
}

interface Snap {
  readonly disposedFinished: boolean;
  readonly capCount: number;
  readonly activeWorkerCount: number;
  readonly activeExecutions: number;
  readonly executionWaiters: number;
  readonly proxiedClientCount: number;
  readonly spawnedDuringDispose: boolean;
  readonly workerSpawnedForRevoked: boolean;
  readonly leakedProxiedClients: number;
}

type Act =
  | { readonly op: "build" }
  | { readonly op: "revoke" }
  | { readonly op: "dispose" }
  | { readonly op: "burst5ThenRevoke" }
  | { readonly op: "burst5ThenDispose" }
  | { readonly op: "connectRacingDispose" }
  | { readonly op: "probeReadOnlyCatalog" }
  | { readonly op: "websearchThenRevoke" };

type Reply =
  | { readonly op: "build"; readonly ok: boolean; readonly error?: string }
  | { readonly op: "revoke" }
  | { readonly op: "dispose" }
  | { readonly op: "burst5ThenRevoke" }
  | { readonly op: "burst5ThenDispose" }
  | { readonly op: "connectRacingDispose"; readonly leaked: number }
  | { readonly op: "probeReadOnlyCatalog"; readonly ok: boolean; readonly tools: readonly string[]; readonly error: string | null }
  | { readonly op: "websearchThenRevoke"; readonly ok: boolean; readonly error: string | null; readonly queried: boolean };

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

const cmHost = host<App, Act, Reply, Snap>({
  open() {
    const cwd = process.cwd();
    const state = { revokeOnWebsearchPermission: false, websearchQueries: 0 };
    const h = new CodeModeHost(
      cwd,
      { enabled: true, mcpAllow: ["fake"] },
      () => [["fake", { type: "local", enabled: true, command: [process.execPath, "-e", FAKE_MCP_INLINE] }]],
      {
        isWebsearchDisabled: () => false,
        websearch: {
          providers: async () => ({ data: [{ id: "tavily", name: "Tavily" }] }),
          query: async () => {
            state.websearchQueries += 1;
            return { data: { providerID: "tavily", results: [] } };
          },
        },
        permission: {
          assert: async () => {
            if (state.revokeOnWebsearchPermission) {
              state.revokeOnWebsearchPermission = false;
              await h.revokeSession("s1");
            }
          },
        },
      },
      () => "build",
    );
    return {
      host: h,
      cwd,
      serverInfo: null,
      disposedFinished: false,
      spawnedDuringDispose: false,
      workerSpawnedForRevoked: false,
      leakedProxiedClients: 0,
      state,
    };
  },
  async act(app, a): Promise<Reply> {
    const h = app.host as any;
    if (a.op === "build") {
      try {
        const res = await app.host.buildMcpServer("s1", app.cwd);
        if (res) app.serverInfo = { url: res.url, auth: res.headers?.[0]?.value ?? "" };
        return { op: "build", ok: true };
      } catch (err) {
        return { op: "build", ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (a.op === "revoke") {
      await app.host.revokeSession("s1");
      return { op: "revoke" };
    }
    if (a.op === "dispose") {
      await app.host.dispose();
      app.disposedFinished = true;
      return { op: "dispose" };
    }

    // Ensure session s1 is provisioned for burst / proxy scenarios.
    if (!app.serverInfo && !h.server.disposed) {
      try {
        const res = await app.host.buildMcpServer("s1", app.cwd);
        if (res) app.serverInfo = { url: res.url, auth: res.headers?.[0]?.value ?? "" };
      } catch {}
    }

    if (a.op === "burst5ThenRevoke") {
      if (!app.serverInfo || h.server.disposed) return { op: "burst5ThenRevoke" };
      const jobs = Array.from({ length: 5 }, (_, i) =>
        callExecute(app.serverInfo!, `await new Promise(r => setTimeout(r, 200)); return ${i};`),
      );
      await sleep(90);
      await app.host.revokeSession("s1");
      await sleep(30);
      if ((h.activeWorkers.get("s1")?.size ?? 0) > 0) {
        app.workerSpawnedForRevoked = true;
      }
      await Promise.allSettled(jobs);
      return { op: "burst5ThenRevoke" };
    }

    if (a.op === "burst5ThenDispose") {
      if (!app.serverInfo || h.server.disposed) return { op: "burst5ThenDispose" };
      const jobs = Array.from({ length: 5 }, (_, i) =>
        callExecute(app.serverInfo!, `await new Promise(r => setTimeout(r, 400)); return ${i};`),
      );
      await sleep(90);
      const dispPromise = app.host.dispose();
      const poll = setInterval(() => {
        let count = 0;
        for (const s of h.activeWorkers.values()) count += s.size;
        if (count > 0) app.spawnedDuringDispose = true;
      }, 5);
      await dispPromise;
      clearInterval(poll);
      app.disposedFinished = true;
      await Promise.allSettled(jobs);
      return { op: "burst5ThenDispose" };
    }

    if (a.op === "probeReadOnlyCatalog") {
      if (!app.serverInfo || h.server.disposed) return { op: "probeReadOnlyCatalog", ok: false, tools: [], error: "no-server" };
      const expectedAuth = app.serverInfo.auth;
      const body = await callExecute(
        app.serverInfo,
        'const found = await search({ server: "fake" }); return found.map((item) => item.tool);',
      );
      const currentToken = h.server.capabilities.get("s1")?.token;
      const revokedMidProbe = h.server.disposed || currentToken === undefined || `Bearer ${currentToken}` !== expectedAuth;
      const failure = (error: string) => ({ op: "probeReadOnlyCatalog" as const, ok: false, tools: [], error: revokedMidProbe ? "revoked-during-probe" : error });
      if (body.startsWith("err:")) return failure(body);
      try {
        const parsed = JSON.parse(body);
        const text = parsed?.result?.content?.[0]?.text;
        if (parsed?.result?.isError === true || typeof text !== "string") {
          return failure(String(text ?? body));
        }
        const value = JSON.parse(text);
        return {
          op: "probeReadOnlyCatalog",
          ok: true,
          tools: Array.isArray(value?.result) ? value.result : [],
          error: null,
        };
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err));
      }
    }

    if (a.op === "websearchThenRevoke") {
      if (h.server.disposed) return { op: "websearchThenRevoke", ok: false, error: "disposed", queried: false };
      if (!app.serverInfo) {
        const res = await app.host.buildMcpServer("s1", app.cwd).catch(() => undefined);
        if (res) app.serverInfo = { url: res.url, auth: res.headers?.[0]?.value ?? "" };
      }
      const cap = h.server.capabilities.get("s1");
      if (!cap) return { op: "websearchThenRevoke", ok: false, error: "no-capability", queried: false };
      const before = app.state.websearchQueries;
      app.state.revokeOnWebsearchPermission = true;
      let error: string | null = null;
      try {
        await h.executeOpenCodeWebsearch(cap, { query: "pinned query" }, Date.now() + 10_000);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      return { op: "websearchThenRevoke", ok: error === null, error, queried: app.state.websearchQueries > before };
    }

    // connectRacingDispose: an existing proxied client closes slowly while another stdio MCP connects
    if (h.server.disposed) return { op: "connectRacingDispose", leaked: h.proxiedClients.size };
    h.proxiedClients.set("existing", { close: () => sleep(150) });
    const connectP = h
      .getOrConnectProxiedClient({
        type: "stdio",
        name: "fake",
        command: process.execPath,
        args: ["-e", FAKE_MCP_INLINE],
      })
      .catch(() => {});
    await sleep(10);
    await app.host.dispose();
    app.disposedFinished = true;
    await connectP;
    app.leakedProxiedClients = h.proxiedClients.size;
    return { op: "connectRacingDispose", leaked: app.leakedProxiedClients };
  },
  observe(app): Snap {
    const h = app.host as any;
    let activeWorkerCount = 0;
    for (const set of h.activeWorkers.values()) activeWorkerCount += set.size;
    return {
      disposedFinished: app.disposedFinished,
      capCount: h.server.capabilities.size,
      activeWorkerCount,
      activeExecutions: Number(h.activeExecutions ?? 0),
      executionWaiters: Array.isArray(h.executionWaiters) ? h.executionWaiters.length : 0,
      proxiedClientCount: h.proxiedClients.size,
      spawnedDuringDispose: app.spawnedDuringDispose,
      workerSpawnedForRevoked: app.workerSpawnedForRevoked,
      leakedProxiedClients: app.leakedProxiedClients,
    };
  },
  async close(app) {
    const h = app.host as any;
    const leftoverClients = [...h.proxiedClients.values()];
    h.proxiedClients.clear();
    await Promise.allSettled(leftoverClients.map((c: any) => c.close?.()));
    const leftoverWorkers = [...h.activeWorkers.values()].flatMap((s: any) => [...s]);
    h.activeWorkers.clear();
    for (const w of leftoverWorkers) {
      try { w.kill("SIGKILL"); } catch {}
    }
    await app.host.dispose().catch(() => {});
  },
});

export default test<Act, Record<string, never>, { cmHost: typeof cmHost }>({
  id: "code-mode-host",
  maxSteps: 3,
  concurrency: 2,
  hosts: { cmHost },
  state: () => ({}),
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.cmHost;
    if (snap.disposedFinished) {
      return [choice({ op: "build" }, 1), choice({ op: "revoke" }, 1)];
    }
    return [
      choice({ op: "build" }, 3),
      choice({ op: "revoke" }, 2),
      choice({ op: "dispose" }, 3),
      choice({ op: "burst5ThenRevoke" }, 1),
      choice({ op: "burst5ThenDispose" }, 1),
      choice({ op: "connectRacingDispose" }, 1),
      ...(snap.capCount > 0
        ? [choice({ op: "probeReadOnlyCatalog" }, 2), choice({ op: "websearchThenRevoke" }, 2)]
        : []),
    ];
  },
  act(w, a) {
    w.hosts.cmHost.send(a);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "probeReadOnlyCatalog" && reply.op === "probeReadOnlyCatalog") {
      if (!reply.ok && (reply.error === "no-server" || reply.error === "revoked-during-probe" || /^(?:err:)/i.test(String(reply.error ?? "")) || /unauthorized|revoked|disposed/i.test(String(reply.error ?? "")))) return;
      assert(reply.ok, "read-only-catalog-probe-succeeds", `read-only catalog probe failed: ${reply.error}`);
      assert(
        JSON.stringify([...reply.tools].sort()) === JSON.stringify(ALLOWED_PROXIED_TOOLS),
        "read-only-catalog-filters-out-non-read-only-tools",
        `proxied read-only catalog exposed ${JSON.stringify(reply.tools)}`,
      );
    }
    if (sent.action.op === "websearchThenRevoke" && reply.op === "websearchThenRevoke") {
      if (reply.error === "no-capability" || reply.error === "disposed") return;
      assert(
        /revoked|disposed/i.test(String(reply.error ?? "")),
        "websearch-rejected-after-capability-revoked",
        `expected a revoked-capability error, got ${JSON.stringify(reply.error)}`,
      );
      assert(
        !reply.queried,
        "websearch-skips-provider-after-capability-revoked",
        "tools.opencode.websearch queried the provider after the session capability was revoked",
      );
    }
  },
  check(w) {
    const snap = w.snapshots.cmHost;
    assert(
      !snap.workerSpawnedForRevoked,
      "revoked-session-spawns-no-worker",
      "queued execution for revoked session s1 spawned a worker after revokeSession() resolved",
    );
    assert(
      !snap.spawnedDuringDispose,
      "no-worker-spawn-during-dispose",
      "queued execution waiter woke up and spawned a worker during CodeModeHost.dispose()",
    );
    assert(
      snap.leakedProxiedClients === 0,
      "dispose-leaks-no-proxied-mcp",
      `CodeModeHost.dispose() leaked ${snap.leakedProxiedClients} proxied stdio MCP client(s)`,
    );
    if (snap.disposedFinished) {
      assert(
        snap.capCount === 0,
        "disposed-no-capabilities",
        `disposed CodeModeHost still holds ${snap.capCount} capability entry(ies)`,
      );
      assert(
        snap.activeWorkerCount === 0,
        "disposed-no-workers",
        `disposed CodeModeHost still holds ${snap.activeWorkerCount} active worker(s)`,
      );
      assert(
        snap.proxiedClientCount === 0,
        "disposed-no-proxied-clients",
        `disposed CodeModeHost still holds ${snap.proxiedClientCount} proxied client(s)`,
      );
      assert(
        snap.activeExecutions === 0 && snap.executionWaiters === 0,
        "disposed-no-executions",
        `disposed CodeModeHost has activeExecutions=${snap.activeExecutions}, waiters=${snap.executionWaiters}`,
      );
    }
  },
});

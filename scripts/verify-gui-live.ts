import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Schema } from "effect";
import { Host } from "@opencode/plugin/host";
import { Rpc } from "@opencode/plugin/rpc";

const PLUGIN_ID = "opencode-agy-client";
const RPC_ID = "agy-client";
const SETTINGS_PAGE_ID = "antigravity";
const SETTINGS_PAGE_TITLE = "Antigravity";
const SETTINGS_EVENT = `rpc.${RPC_ID}.settings_changed`;
const QUOTA_EVENT = `rpc.${RPC_ID}.quota_updated`;
const STATE_EVENT = `rpc.${RPC_ID}.state_changed`;

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const bundlePath = path.join(repoRoot, "src", "gui-experimental.cjs");
const modulesPath = path.join(repoRoot, "node_modules", "@opencode", "plugin", "dist", "gui", "modules.js");
const verbose = process.env.VERIFY_GUI_LIVE_VERBOSE === "1";

const checks: Record<string, boolean> = {};
const details: Record<string, unknown> = {};
const assertionErrors: string[] = [];
const runtimeErrors: string[] = [];
const unhandledRejections: string[] = [];
const cleanupErrors: string[] = [];

function formatError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}${err.stack ? `\n${err.stack}` : ""}`;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function recordRuntime(stage: string, err: unknown): void {
  runtimeErrors.push(`${stage}: ${formatError(err)}`);
}

function recordCleanup(stage: string, err: unknown): void {
  cleanupErrors.push(`${stage}: ${formatError(err)}`);
}

function check(name: string, condition: boolean, detail?: unknown): boolean {
  checks[name] = Boolean(condition);
  if (detail !== undefined) details[name] = detail;
  if (!condition) {
    let text = "";
    if (typeof detail === "string") text = detail;
    else if (detail !== undefined) {
      try {
        text = JSON.stringify(detail);
      } catch {
        text = String(detail);
      }
    }
    assertionErrors.push(`${name}${text ? `: ${text.slice(0, 800)}` : ""}`);
  }
  return Boolean(condition);
}

function progress(message: string): void {
  if (verbose) console.error(`[verify-gui-live] ${message}`);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(100);
  }
  return Boolean(await predicate());
}

process.on("uncaughtException", (err) => {
  runtimeErrors.push(`uncaughtException: ${formatError(err)}`);
});
process.on("unhandledRejection", (reason) => {
  unhandledRejections.push(`unhandledRejection: ${formatError(reason)}`);
});

interface RunPaths {
  readonly runRoot: string;
  readonly configRoot: string;
  readonly dataRoot: string;
  readonly cacheRoot: string;
  readonly stateRoot: string;
  readonly wsDir: string;
  readonly configFile: string;
}

function createRunPaths(): RunPaths {
  const runRoot = path.join(
    os.tmpdir(),
    "opencode",
    `verify-gui-live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const configRoot = path.join(runRoot, "config");
  const dataRoot = path.join(runRoot, "data");
  const cacheRoot = path.join(runRoot, "cache");
  const stateRoot = path.join(runRoot, "state");
  const wsDir = path.join(runRoot, "ws");
  for (const dir of [path.join(configRoot, "opencode"), dataRoot, cacheRoot, stateRoot, wsDir]) {
    mkdirSync(dir, { recursive: true });
  }
  return { runRoot, configRoot, dataRoot, cacheRoot, stateRoot, wsDir, configFile: path.join(configRoot, "opencode", "opencode.jsonc") };
}

function resolveOpencodeExecutable(): string | undefined {
  const override = process.env.OPENCODE_VERIFY_BIN?.trim();
  if (override && existsSync(override)) return override;
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const names = process.platform === "win32" ? ["opencode.exe"] : ["opencode"];
  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  if (process.platform === "win32") {
    for (const dir of pathDirs) {
      if (!existsSync(path.join(dir, "opencode.cmd"))) continue;
      const derived = path.join(dir, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
      if (existsSync(derived)) return derived;
    }
  }
  return undefined;
}

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function basicAuthHeader(password: string): string {
  return `Basic ${btoa(`opencode:${password}`)}`;
}

async function readBody(response: Response): Promise<any> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return { text: text.slice(0, 4000) };
  }
}

class LiveEventStream {
  private readonly listeners = new Map<string, Set<(event: any) => void>>();
  private readonly countsByType = new Map<string, number>();
  private readonly lastByType = new Map<string, any>();
  private readonly eventLog: any[] = [];
  private readonly abortController = new AbortController();
  private loop: Promise<void> | undefined;
  connected = false;

  constructor(
    private readonly baseUrl: string,
    private readonly authHeader: string,
  ) {}

  start(): void {
    this.loop = this.run().catch((err) => {
      if (!this.abortController.signal.aborted) recordRuntime("sse-stream", err);
    });
  }

  count(type: string): number {
    return this.countsByType.get(type) ?? 0;
  }

  last(type: string): any {
    return this.lastByType.get(type);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  receivedTypes(): string[] {
    return [...this.countsByType.keys()].sort();
  }

  recentEvents(limit = 40): any[] {
    return this.eventLog.slice(-limit).map((event) => ({ type: event?.type, data: event?.data }));
  }

  on(type: string, handler: (event: any) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  async waitForNext(type: string, timeoutMs: number): Promise<any | undefined> {
    const baseline = this.count(type);
    const seen = await waitUntil(() => this.count(type) > baseline, timeoutMs);
    return seen ? this.last(type) : undefined;
  }

  async close(): Promise<void> {
    this.abortController.abort();
    await this.loop?.catch(() => {});
  }

  private handleFrame(frame: string): void {
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    let parsed: any;
    try {
      parsed = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    const type = typeof parsed?.type === "string" ? parsed.type : "";
    if (!type) return;
    if (type === "server.connected") this.connected = true;
    this.countsByType.set(type, this.count(type) + 1);
    this.lastByType.set(type, parsed);
    this.eventLog.push(parsed);
    if (this.eventLog.length > 1000) this.eventLog.splice(0, this.eventLog.length - 1000);
    const handlers = this.listeners.get(type);
    if (!handlers) return;
    for (const handler of [...handlers]) {
      try {
        handler(parsed);
      } catch (err) {
        recordRuntime(`sse-handler:${type}`, err);
      }
    }
  }

  private async run(): Promise<void> {
    const response = await fetch(`${this.baseUrl}/api/event`, {
      headers: { Authorization: this.authHeader },
      signal: this.abortController.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`GET /api/event failed with HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let separator = /\r?\n\r?\n/.exec(buffer);
      while (separator) {
        const frame = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        if (frame.trim()) this.handleFrame(frame);
        separator = /\r?\n\r?\n/.exec(buffer);
      }
    }
  }
}

interface ServerRuntime {
  readonly child: ReturnType<typeof spawn>;
  readonly pid: number;
  readonly port: number;
  readonly baseUrl: string;
  readonly authHeader: string;
  readonly logTail: () => string;
  readonly exited: () => boolean;
}

function appendLog(current: string, chunk: unknown): string {
  const next = `${current}${Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk)}`;
  return next.length > 64 * 1024 ? next.slice(-64 * 1024) : next;
}

function startServer(
  executable: string,
  paths: RunPaths,
  port: number,
  password: string,
): { runtime: ServerRuntime; envSummary: Record<string, unknown> } {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") childEnv[key] = value;
  }
  childEnv.XDG_CONFIG_HOME = paths.configRoot;
  childEnv.XDG_DATA_HOME = paths.dataRoot;
  childEnv.XDG_CACHE_HOME = paths.cacheRoot;
  childEnv.XDG_STATE_HOME = paths.stateRoot;
  childEnv.OPENCODE_PASSWORD = password;
  const unsetKeys = [
    "OPENCODE_CONFIG",
    "OPENCODE_CONFIG_DIR",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_DB",
    "OPENCODE_SERVER_PASSWORD",
    "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
  ];
  for (const key of unsetKeys) delete childEnv[key];

  const child = spawn(executable, ["serve", "--port", String(port), "--hostname", "127.0.0.1"], {
    cwd: paths.wsDir,
    env: childEnv,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  let exited = false;
  child.stdout?.on("data", (chunk) => {
    logs = appendLog(logs, chunk);
  });
  child.stderr?.on("data", (chunk) => {
    logs = appendLog(logs, chunk);
  });
  child.on("exit", () => {
    exited = true;
  });
  child.on("error", (err) => {
    logs = appendLog(logs, `spawn error: ${formatError(err)}`);
    exited = true;
  });
  const pid = child.pid ?? 0;
  return {
    runtime: {
      child,
      pid,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      authHeader: basicAuthHeader(password),
      logTail: () => logs.slice(-5000),
      exited: () => exited,
    },
    envSummary: {
      xdgConfigHome: paths.configRoot,
      xdgDataHome: paths.dataRoot,
      xdgCacheHome: paths.cacheRoot,
      xdgStateHome: paths.stateRoot,
      unset: unsetKeys,
    },
  };
}

async function getJson(url: string, authHeader: string, timeoutMs = 5000): Promise<{ status: number; body: any }> {
  const response = await fetch(url, {
    headers: { Authorization: authHeader },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, body: await readBody(response) };
}

async function postJson(
  url: string,
  authHeader: string,
  body: unknown,
  timeoutMs = 30_000,
): Promise<{ status: number; body: any; text: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: authHeader, "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let parsed: any;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  return { status: response.status, body: parsed, text };
}

function rpcUrl(baseUrl: string, wsDir: string, method: string): string {
  const url = new URL(`/api/rpc/${encodeURIComponent(RPC_ID)}/${encodeURIComponent(method)}`, baseUrl);
  url.searchParams.set("location[directory]", wsDir);
  return url.toString();
}

async function createLiveRpcInvoker(server: ServerRuntime, wsDir: string) {
  return async (method: string, input: unknown, options?: any): Promise<any> => {
    const url = new URL(rpcUrl(server.baseUrl, wsDir, method));
    const directory = options?.location?.directory;
    if (typeof directory === "string" && directory.trim()) {
      url.searchParams.set("location[directory]", directory.trim());
    }
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: server.authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ input: input ?? {} }),
      signal: options?.signal ?? AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let body: any;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const message =
        typeof body?.message === "string"
          ? body.message
          : `RPC ${RPC_ID}.${method} failed with HTTP ${response.status}`;
      const error = new Error(message);
      if (body && typeof body === "object") Object.assign(error, body);
      throw error;
    }
    return body?.output;
  };
}

function createLiveClient(
  server: ServerRuntime,
  wsDir: string,
  invoke: (method: string, input: unknown, options?: any) => Promise<any>,
) {
  const request = async (method: string, input: unknown, options?: any) => invoke(method, input, options);
  const client: any = {
    rpc(definition: any) {
      const rpcClient: any = {};
      for (const method of Object.keys(definition?.methods ?? {})) {
        rpcClient[method] = (input?: unknown, options?: any) => request(method, input, options);
      }
      rpcClient.events = {
        on: () => () => {},
        subscribe: async function* () {},
      };
      return rpcClient;
    },
    plugin: {
      list: async () => {
        const url = new URL("/api/plugin", server.baseUrl);
        url.searchParams.set("location[directory]", wsDir);
        const result = await getJson(url.toString(), server.authHeader);
        return { data: Array.isArray(result.body?.data) ? result.body.data : Array.isArray(result.body) ? result.body : [] };
      },
      check: async () => {
        const url = new URL("/api/plugin/check", server.baseUrl);
        url.searchParams.set("location[directory]", wsDir);
        const result = await postJson(url.toString(), server.authHeader, {});
        return { data: Array.isArray(result.body?.data) ? result.body.data : [] };
      },
      update: async () => {
        const url = new URL("/api/plugin/update", server.baseUrl);
        url.searchParams.set("location[directory]", wsDir);
        await postJson(url.toString(), server.authHeader, { targets: [] });
      },
    },
  };
  return client;
}

function mockComponent(kind: string) {
  return (props: any) => Object.defineProperties({ kind }, Object.getOwnPropertyDescriptors(props ?? {}));
}

interface KeyedHook {
  source: () => unknown;
  fn: (value: unknown) => void;
  otherwise?: () => void;
  equals?: (previous: unknown, next: unknown) => boolean;
  lastKey: unknown;
  hasKey: boolean;
}

interface LatestHook {
  source: () => unknown;
  fetch: (value: unknown, signal: AbortSignal) => Promise<unknown>;
  state: { latest: unknown; loading: boolean; error: unknown };
  controller?: AbortController;
  lastKey: unknown;
}

const keyedHooks: KeyedHook[] = [];
const latestHooks: LatestHook[] = [];

const CommandToken = { kind: "registry" as const, id: "command" };
const ComposerPillToken = { kind: "registry" as const, id: "composer-pill" };
const SettingsPageToken = { kind: "registry" as const, id: "settings-page" };

const guiSdk = {
  Plugin: { define: (definition: any) => definition },
  Command: CommandToken,
  ComposerPill: ComposerPillToken,
  SettingsPage: SettingsPageToken,
  Store: {
    global: (_schema: unknown, initial: unknown) => ({ initial }),
  },
  createKeyed(
    source: () => unknown,
    fn: (value: unknown) => void,
    options?: { otherwise?: () => void; equals?: (previous: unknown, next: unknown) => boolean },
  ) {
    keyedHooks.push({
      source,
      fn,
      otherwise: options?.otherwise,
      equals: options?.equals,
      lastKey: undefined,
      hasKey: false,
    });
  },
  createLatest(source: () => unknown, fetchFn: (value: unknown, signal: AbortSignal) => Promise<unknown>) {
    const state = { latest: undefined as unknown, loading: false, error: undefined as unknown };
    latestHooks.push({ source, fetch: fetchFn, state, lastKey: Symbol("initial") });
    return state;
  },
};

function createComponent(component: any, props: any): any {
  if (typeof component === "function") return component(props ?? {});
  return { kind: "component", component, props };
}

async function flushReactive(): Promise<void> {
  for (const hook of [...keyedHooks]) {
    const next = hook.source();
    const active = next !== undefined && next !== null && next !== false;
    if (!active) {
      if (hook.hasKey) {
        hook.hasKey = false;
        hook.lastKey = undefined;
        hook.otherwise?.();
      }
      continue;
    }
    if (hook.hasKey && (hook.lastKey === next || hook.equals?.(hook.lastKey, next))) continue;
    hook.hasKey = true;
    hook.lastKey = next;
    hook.fn(next);
  }
  for (const hook of [...latestHooks]) {
    const next = hook.source();
    if (next === hook.lastKey) continue;
    hook.lastKey = next;
    hook.controller?.abort();
    if (next === undefined || next === null || next === false) {
      hook.state.loading = false;
      hook.state.error = undefined;
      continue;
    }
    const controller = new AbortController();
    hook.controller = controller;
    hook.state.loading = true;
    hook.state.error = undefined;
    try {
      const result = await hook.fetch(next, controller.signal);
      if (!controller.signal.aborted) {
        hook.state.latest = result;
        hook.state.loading = false;
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        hook.state.error = err;
        hook.state.loading = false;
      }
    }
  }
}

async function flushUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await flushReactive();
    if (predicate()) return true;
    await sleep(100);
  }
  await flushReactive();
  return predicate();
}

function sectionsOf(layout: any): any[] {
  const children = layout?.children;
  return Array.isArray(children) ? children : children ? [children] : [];
}

function sectionTitles(layout: any): string[] {
  return sectionsOf(layout).map((section) => (typeof section?.title === "string" ? section.title : ""));
}

function sectionByTitle(layout: any, title: string): any {
  return sectionsOf(layout).find((section) => section?.title === title);
}

function rowsOf(section: any): any[] {
  const children = section?.children;
  return Array.isArray(children) ? children : children ? [children] : [];
}

function rowByTitle(layout: any, sectionTitle: string, rowTitle: string): any {
  return rowsOf(sectionByTitle(layout, sectionTitle)).find((row) => row?.title === rowTitle);
}

function isPidAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function stopServer(server: ServerRuntime): Promise<boolean> {
  if (!server.pid) return true;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
  } else {
    try {
      process.kill(server.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await waitUntil(() => !isPidAlive(server.pid), 15_000);
  return !isPidAlive(server.pid);
}

const summary: Record<string, any> = {
  ok: false,
  generatedAt: new Date().toISOString(),
  pluginId: PLUGIN_ID,
  rpcId: RPC_ID,
  repoRoot,
  bundlePath,
  runRoot: undefined,
  workspaceDir: undefined,
  server: {},
  checks,
  details,
  runtimeErrors: 0,
  unhandledRejections: 0,
  settingsPageOk: false,
  settingsSyncOk: false,
  sseSettingsChangedOk: false,
  composerPillOk: false,
  cleanupOk: false,
  quotaMode: "not_run",
  errors: [] as string[],
  durationMs: 0,
};

const startedAt = Date.now();
let paths: RunPaths | undefined;
let server: ServerRuntime | undefined;
let eventStream: LiveEventStream | undefined;
let pluginAbort: AbortController | undefined;
let cleanupFunction: any;
let cleanupRan = false;
let pluginDef: any;
let commands: any[] = [];
let pills: any[] = [];
let settingsPages: any[] = [];
let openedDialogs: any[] = [];
let toasts: any[] = [];
let copiedTexts: string[] = [];
let currentModel: any = { providerID: "openai", modelID: "gpt-5" };
let session: any;
let screen: any;
let settingsSnapshotRaw: any;

try {
  paths = createRunPaths();
  summary.runRoot = paths.runRoot;
  summary.workspaceDir = paths.wsDir;
  const password = crypto.randomUUID().replaceAll("-", "");
  const config = { plugins: [{ package: repoRoot }] };
  writeFileSync(paths.configFile, JSON.stringify(config, null, 2), "utf8");
  summary.config = { configFile: paths.configFile };

  const executable = resolveOpencodeExecutable();
  check("opencodeResolved", Boolean(executable), executable);
  summary.server.executable = executable;
  if (!executable) {
    throw new Error("The opencode CLI was not found on PATH. Set OPENCODE_VERIFY_BIN to its executable.");
  }

  const port = await freeLoopbackPort();
  progress(`starting isolated server on 127.0.0.1:${port}`);
  const started = startServer(executable, paths, port, password);
  server = started.runtime;
  summary.server.pid = server.pid;
  summary.server.port = port;
  summary.server.env = started.envSummary;

  let info: any;
  const infoReady = await waitUntil(async () => {
    if (server?.exited()) return true;
    try {
      const response = await fetch(`${server!.baseUrl}/api/info`, {
        headers: { Authorization: server!.authHeader },
        signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) return false;
      info = await readBody(response);
      return true;
    } catch {
      return false;
    }
  }, 30_000);
  if (!infoReady || server.exited() || !info) {
    summary.server.logTail = server.logTail();
    throw new Error(
      `Isolated opencode serve did not answer GET /api/info within 30s${server.exited() ? " (process exited)" : ""}.`,
    );
  }
  check("serverStarted", true, { version: info.version, pid: info.pid, urls: info.urls });
  summary.server.version = info.version;

  eventStream = new LiveEventStream(server.baseUrl, server.authHeader);
  eventStream.start();
  const connected = await waitUntil(() => eventStream?.connected === true || eventStream!.count("server.connected") > 0, 15_000);
  check("sseConnected", connected, { receivedTypes: eventStream.receivedTypes() });
  if (!connected) throw new Error("SSE stream did not report server.connected within 15s.");

  let pluginInfo: any;
  const pluginActive = await waitUntil(async () => {
    if (server?.exited()) return true;
    try {
      const url = new URL("/api/plugin", server!.baseUrl);
      url.searchParams.set("location[directory]", paths!.wsDir);
      const result = await getJson(url.toString(), server!.authHeader);
      const list = Array.isArray(result.body?.data) ? result.body.data : Array.isArray(result.body) ? result.body : [];
      pluginInfo = list.find((entry: any) => entry?.id === PLUGIN_ID);
      return pluginInfo?.state?.status === "active";
    } catch {
      return false;
    }
  }, 60_000);
  const pluginFeaturesOk =
    pluginInfo?.features?.server === true &&
    pluginInfo?.features?.rpc === true &&
    pluginInfo?.features?.gui === true;
  const normalizePath = (value: string): string =>
    process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const pluginSourceOk =
    typeof pluginInfo?.source?.path === "string" &&
    normalizePath(pluginInfo.source.path) === normalizePath(repoRoot);
  check(
    "pluginActive",
    Boolean(pluginActive) && pluginFeaturesOk && pluginSourceOk,
    pluginInfo
      ? {
          id: pluginInfo.id,
          source: pluginInfo.source,
          features: pluginInfo.features,
          state: pluginInfo.state,
          expectedPath: repoRoot,
          featuresOk: pluginFeaturesOk,
          sourceOk: pluginSourceOk,
        }
      : undefined,
  );
  summary.server.plugin = pluginInfo
    ? { id: pluginInfo.id, source: pluginInfo.source, features: pluginInfo.features, state: pluginInfo.state }
    : undefined;
  if (!pluginActive) {
    summary.server.logTail = server.logTail();
    throw new Error(`${PLUGIN_ID} did not become active in the isolated server within 60s.`);
  }

  const guiUrl = new URL("/api/plugin/gui", server.baseUrl);
  guiUrl.searchParams.set("id", PLUGIN_ID);
  guiUrl.searchParams.set("location[directory]", paths.wsDir);
  const guiResponse = await getJson(guiUrl.toString(), server.authHeader, 30_000);
  const guiBundle = guiResponse.body?.data ?? guiResponse.body;
  const guiServedOk = guiResponse.status === 200 && typeof guiBundle?.code === "string";
  check("guiBundleServed", guiServedOk, { status: guiResponse.status, keys: guiBundle ? Object.keys(guiBundle) : [] });
  if (!guiServedOk) throw new Error(`GET /api/plugin/gui failed with HTTP ${guiResponse.status}.`);
  check(
    "bundleRevision",
    typeof guiBundle.revision === "string" && guiBundle.revision.trim().length > 0,
    guiBundle.revision,
  );
  const localBundleCode = readFileSync(bundlePath, "utf8");
  const servedBundleMatches = guiBundle.code === localBundleCode;
  check("servedBundleMatches", servedBundleMatches, {
    servedLength: guiBundle.code.length,
    localLength: localBundleCode.length,
    bundlePath,
  });

  const resolved = Host.resolve({ directory: repoRoot });
  const resolvedGui = resolved.gui;
  const resolvedGuiPath = resolvedGui
    ? resolvedGui.startsWith("file:")
      ? fileURLToPath(resolvedGui)
      : path.resolve(repoRoot, resolvedGui)
    : undefined;
  check("hostResolveOk", Boolean(resolvedGuiPath) && path.resolve(resolvedGuiPath!) === path.resolve(bundlePath), {
    resolvedGui,
    resolvedGuiPath,
    bundlePath,
  });

  const modulesUrl = pathToFileURL(modulesPath).href;
  const modulesModule: any = await import(modulesUrl);
  const allowedExternals = new Set<string>([...modulesModule.pluginSharedModules, ...modulesModule.pluginWindowModules]);
  const requiredSpecifiers = [
    ...new Set([...guiBundle.code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map((match: any) => match[2] as string)),
  ].sort();
  const unexpectedExternals = requiredSpecifiers.filter((specifier) => !allowedExternals.has(specifier));
  const expectedExternals = ["@opencode/plugin/gui", "@opencode/plugin/rpc", "effect", "solid-js"];
  const missingExternals = expectedExternals.filter((specifier) => !requiredSpecifiers.includes(specifier));
  check("bundleExternalsOk", unexpectedExternals.length === 0 && missingExternals.length === 0, {
    requiredSpecifiers,
    unexpectedExternals,
    missingExternals,
  });

  const invokeLiveRpc = await createLiveRpcInvoker(server, paths.wsDir);
  const liveClient = createLiveClient(server, paths.wsDir, invokeLiveRpc);

  const fakeModule = { exports: {} as Record<string, any> };
  const fakeRequire = (id: string) => {
    if (id === "@opencode/plugin/gui") return guiSdk;
    if (id === "@opencode/plugin/rpc") return { Rpc };
    if (id === "effect") return { Schema };
    if (id === "solid-js") return { createComponent };
    throw new Error(`Unexpected require in GUI bundle: ${id}`);
  };
  try {
    new Function("require", "exports", "module", guiBundle.code)(fakeRequire, fakeModule.exports, fakeModule);
  } catch (err) {
    recordRuntime("bundle-eval", err);
  }
  pluginDef = fakeModule.exports.default;
  const bundleEvaluated = typeof pluginDef?.setup === "function";
  check("bundleEvaluated", bundleEvaluated, { exportKeys: Object.keys(fakeModule.exports) });
  if (!bundleEvaluated) throw new Error("The evaluated GUI bundle did not export a default Plugin.define definition with setup().");

  const memoryStores = new Map<string, any>();
  const updatePrefsState = { autoCheck: false, lastCheckedAt: 0 };
  const serverRef = {
    id: "sidecar",
    name: "Isolated opencode",
    url: server.baseUrl,
    password,
    client: liveClient,
    data: eventStream,
    local: true,
    builtin: false,
    compatible: true,
    connected: true,
  };
  session = {
    id: "ses_verify_gui",
    key: `sidecar\nses_verify_gui`,
    tab: "tab_verify_gui",
    pending: false,
    directory: paths.wsDir,
    location: { directory: paths.wsDir },
    server: serverRef,
    visit: {},
  };
  screen = {
    composer: {
      model: () => currentModel,
      focused: () => false,
      delivery: () => undefined,
      attach: () => {},
      update: () => {},
      detach: () => {},
      send: () => {},
    },
  };
  pluginAbort = new AbortController();
  const declaredIcons =
    pluginDef?.icons && typeof pluginDef.icons === "object" ? (pluginDef.icons as Record<string, string>) : {};
  const iconNames = Object.fromEntries(
    Object.keys(declaredIcons).map((name) => [name, `${PLUGIN_ID}.${name}`]),
  );
  const ui = {
    SettingsLayout: mockComponent("SettingsLayout"),
    SettingsSection: mockComponent("SettingsSection"),
    SettingsRow: mockComponent("SettingsRow"),
    Switch: mockComponent("Switch"),
    Select: mockComponent("Select"),
    TextInput: mockComponent("TextInput"),
    Button: mockComponent("Button"),
    Loader: mockComponent("Loader"),
    Dialog: mockComponent("Dialog"),
    Markdown: mockComponent("Markdown"),
    Code: mockComponent("Code"),
  };
  const ctx = {
    id: PLUGIN_ID,
    options: {},
    signal: pluginAbort.signal,
    client: liveClient,
    stores: {
      updatePrefs: {
        get value() {
          return updatePrefsState;
        },
        ready: () => true,
        update: (mutate: (draft: any) => void) => {
          mutate(updatePrefsState);
        },
        set: (next: any) => {
          Object.assign(updatePrefsState, next);
        },
      },
    },
    sessions: { current: () => session, list: () => [session] },
    screen: { current: () => screen },
    servers: {
      list: () => [serverRef.id],
      get: (id: string) => (id === serverRef.id ? serverRef : undefined),
    },
    storage: {
      memory: (key: string, { initial }: { initial: any }) => {
        if (!memoryStores.has(key)) memoryStores.set(key, structuredClone(initial));
        const store = memoryStores.get(key);
        return [store, (mutate: (draft: any) => void) => mutate(store)] as const;
      },
    },
    system: {
      copy: async (text: string) => {
        copiedTexts.push(text);
      },
    },
    dialogs: {
      open: (render: (handle: { close: () => void }) => any) => {
        const entry: any = { tree: undefined, closed: false };
        const handle = {
          close: () => {
            entry.closed = true;
          },
        };
        entry.tree = render(handle);
        openedDialogs.push(entry);
        return handle;
      },
      alert: async (options: unknown) => {
        openedDialogs.push({ tree: { kind: "Alert", options }, closed: true });
      },
      confirm: async () => true,
    },
    toast: {
      show: (options: unknown) => {
        toasts.push(options);
        return { dismiss: () => {} };
      },
    },
    ui,
    icons: iconNames,
    add: (registry: any, item: any) => {
      if (registry === CommandToken) commands.push(item);
      if (registry === ComposerPillToken) pills.push(item);
      if (registry === SettingsPageToken) settingsPages.push(item);
      return () => {};
    },
  };

  let setupResult: any;
  try {
    setupResult = pluginDef.setup(ctx);
  } catch (err) {
    recordRuntime("setup", err);
  }
  const setupSynchronous =
    setupResult === undefined ||
    (typeof setupResult === "function" && typeof setupResult.then !== "function");
  cleanupFunction = setupResult;
  check("setupSynchronous", setupSynchronous, {
    type: typeof setupResult,
    thenable: typeof setupResult?.then === "function",
  });

  const commandsCount = commands.length;
  const pillsCount = pills.length;
  const pagesCount = settingsPages.length;
  check("registrationsOk", commandsCount === 6 && pillsCount === 1 && pagesCount === 1, {
    commands: commandsCount,
    pills: pillsCount,
    settingsPages: pagesCount,
  });

  const page = settingsPages[0];
  check(
    "settingsPageRegistered",
    Boolean(page) &&
      page.id === SETTINGS_PAGE_ID &&
      page.title === SETTINGS_PAGE_TITLE &&
      Array.isArray(page.entries) &&
      page.entries.length > 0,
    page ? { id: page.id, title: page.title, icon: page.icon, entries: page.entries?.length } : undefined,
  );

  await flushReactive();
  const settingsListenerReady = await waitUntil(
    () => eventStream!.listenerCount(SETTINGS_EVENT) >= 1,
    10_000,
  );
  check("settingsListenerRegistered", settingsListenerReady, {
    settingsChanged: eventStream.listenerCount(SETTINGS_EVENT),
  });

  let renderSettings = (): any => undefined;
  if (page && typeof page.render === "function") {
    renderSettings = () => page.render({});
  }
  const settingsLoaded = await waitUntil(() => {
    const layout = renderSettings();
    return Boolean(layout && rowByTitle(layout, "Desktop & TUI", "Desktop quota pill"));
  }, 20_000);
  check("settingsSnapshotLoaded", settingsLoaded, {
    sectionTitles: sectionTitles(renderSettings()),
  });

  settingsSnapshotRaw = await invokeLiveRpc("getSettings", {});
  const snapshotValid =
    settingsSnapshotRaw &&
    typeof settingsSnapshotRaw === "object" &&
    settingsSnapshotRaw.effective &&
    typeof settingsSnapshotRaw.effective === "object" &&
    settingsSnapshotRaw.overrides &&
    typeof settingsSnapshotRaw.overrides === "object" &&
    settingsSnapshotRaw.quotaBridgeToken &&
    typeof settingsSnapshotRaw.quotaBridgeToken === "object" &&
    settingsSnapshotRaw.quotaBridgePort &&
    typeof settingsSnapshotRaw.quotaBridgePort === "object" &&
    Array.isArray(settingsSnapshotRaw.availableMcpServers) &&
    typeof settingsSnapshotRaw.updatedAt === "number";
  check("settingsRpcOk", Boolean(snapshotValid), snapshotValid ? {
    effectiveGui: settingsSnapshotRaw.effective.gui,
    overrides: settingsSnapshotRaw.overrides,
    quotaBridgeToken: settingsSnapshotRaw.quotaBridgeToken,
    quotaBridgePort: settingsSnapshotRaw.quotaBridgePort,
    legacyOptionsNotice: settingsSnapshotRaw.legacyOptionsNotice,
    availableMcpServers: settingsSnapshotRaw.availableMcpServers.length,
    updatedAt: settingsSnapshotRaw.updatedAt,
  } : settingsSnapshotRaw);

  let initialLayout: any;
  let targetedLayout: any;
  let renderError: unknown;
  try {
    initialLayout = renderSettings();
    targetedLayout = page?.render ? page.render({ target: "agy-gui-quota-pill" }) : undefined;
  } catch (err) {
    renderError = err;
    recordRuntime("settings-render", err);
  }
  const expectedSectionTitles = [
    "Desktop & TUI",
    "Updates",
    "Bridges & Authentication",
    "Code Mode MCP Access",
    "ACP MCP Forwarding",
    "Quota Bridge",
    "Reset",
  ];
  const actualSectionTitles = sectionTitles(initialLayout);
  const renderOk =
    !renderError &&
    initialLayout?.kind === "SettingsLayout" &&
    initialLayout?.title === SETTINGS_PAGE_TITLE &&
    expectedSectionTitles.every((title) => actualSectionTitles.includes(title)) &&
    targetedLayout?.kind === "SettingsLayout";
  check("settingsPageRender", Boolean(renderOk), {
    renderError: renderError ? formatError(renderError) : undefined,
    kind: initialLayout?.kind,
    title: initialLayout?.title,
    sectionTitles: actualSectionTitles,
    targetedKind: targetedLayout?.kind,
  });

  const quotaPillRow = rowByTitle(initialLayout, "Desktop & TUI", "Desktop quota pill");
  const skillsRow = rowByTitle(initialLayout, "Bridges & Authentication", "Skills bridge");
  const codeModeRow = rowByTitle(initialLayout, "Bridges & Authentication", "Code Mode bridge");
  const authRow = rowByTitle(initialLayout, "Bridges & Authentication", "Fallback authentication method");
  const autoCheckRow = rowByTitle(initialLayout, "Updates", "Automatic update checks");
  const quotaBridgeRow = rowByTitle(initialLayout, "Quota Bridge", "Enable local quota bridge");
  const quotaPortRow = rowByTitle(initialLayout, "Quota Bridge", "Quota bridge port");
  const quotaTokenRow = rowByTitle(initialLayout, "Quota Bridge", "Quota bridge Bearer token");
  const resetRow = rowByTitle(initialLayout, "Reset", "Reset Antigravity settings");
  const noMcpRow = rowByTitle(initialLayout, "Code Mode MCP Access", "No OpenCode MCP servers detected");
  const defaults = settingsSnapshotRaw.effective;
  const syncOk =
    quotaPillRow?.children?.checked === true &&
    skillsRow?.children?.checked === true &&
    codeModeRow?.children?.checked === true &&
    authRow?.children?.value === "" &&
    autoCheckRow?.children?.checked === true &&
    quotaBridgeRow?.children?.checked === true &&
    typeof quotaPortRow?.description === "string" &&
    quotaPortRow.description.includes("Automatic ephemeral loopback port") &&
    typeof quotaTokenRow?.description === "string" &&
    quotaTokenRow.description.includes("No static token configured") &&
    typeof resetRow?.description === "string" &&
    resetRow.description.includes("No saved overrides") &&
    Boolean(noMcpRow) &&
    defaults.gui.quotaPill === true &&
    defaults.skills === true &&
    defaults.worktrees === true &&
    defaults.codeMode.enabled === true &&
    defaults.mcpForward.enabled === true &&
    defaults.quotaBridge.enabled === true &&
    defaults.quotaBridge.port === 0 &&
    defaults.tui.commands === true &&
    defaults.updates.autoCheck === true &&
    settingsSnapshotRaw.quotaBridgePort.port === 0 &&
    settingsSnapshotRaw.quotaBridgePort.source === "default" &&
    settingsSnapshotRaw.quotaBridgePort.readOnly === false &&
    settingsSnapshotRaw.legacyOptionsNotice === undefined &&
    Object.keys(settingsSnapshotRaw.overrides).length === 0;
  check("settingsSyncMatches", Boolean(syncOk), {
    quotaPill: quotaPillRow?.children?.checked,
    skills: skillsRow?.children?.checked,
    codeMode: codeModeRow?.children?.checked,
    authMethod: authRow?.children?.value,
    autoCheck: autoCheckRow?.children?.checked,
    quotaBridge: quotaBridgeRow?.children?.checked,
    quotaPortDescription: quotaPortRow?.description,
    quotaTokenDescription: quotaTokenRow?.description,
    resetDescription: resetRow?.description,
    noMcpRow: Boolean(noMcpRow),
    quotaBridgePort: settingsSnapshotRaw.quotaBridgePort,
    legacyOptionsNotice: settingsSnapshotRaw.legacyOptionsNotice,
    overrides: settingsSnapshotRaw.overrides,
  });

  const pill = pills[0];
  currentModel = { providerID: "openai", modelID: "gpt-5" };
  const nonAgyPill = pill?.show ? pill.show({ session, screen }) : undefined;
  check("composerPillHidesNonAgy", nonAgyPill === undefined, nonAgyPill);

  let quotaMode = "not_run";
  let quotaErrorDetail: unknown;
  try {
    const quotaOutput = await invokeLiveRpc("quota", {});
    const quotaEntries = Array.isArray(quotaOutput?.entries) ? quotaOutput.entries : [];
    const quotaText = typeof quotaOutput?.text === "string" ? quotaOutput.text : "";
    quotaMode = quotaEntries.length > 0 ? "ok" : "invalid";
    check("quotaRpc", quotaMode === "ok" && quotaText.length > 0, {
      entries: quotaEntries.length,
      textLength: quotaText.length,
    });
  } catch (err: any) {
    if (err?.type === "quota_failed") {
      quotaMode = "quota_failed";
      quotaErrorDetail = { type: err.type, message: err.message, data: err.data };
      check("quotaRpc", true, quotaErrorDetail);
    } else {
      quotaMode = "error";
      quotaErrorDetail = formatError(err);
      recordRuntime("quota-rpc", err);
      check("quotaRpc", false, quotaErrorDetail);
    }
  }
  summary.quotaMode = quotaMode;

  currentModel = { providerID: "agy-client", modelID: "gemini-3-pro" };
  const quotaBaseline = eventStream.count(QUOTA_EVENT);
  const pillVisible = await flushUntil(() => {
    if (!pill?.show) return false;
    const view = pill.show({ session, screen });
    return Boolean(view && typeof view.label === "string" && view.label.length > 0);
  }, 30_000);
  const agyPill = pill?.show ? pill.show({ session, screen }) : undefined;
  check("composerPillShowsAgy", pillVisible && Boolean(agyPill?.label), {
    label: agyPill?.label,
    tone: agyPill?.tone,
    rows: Array.isArray(agyPill?.rows) ? agyPill.rows.length : undefined,
  });

  const quotaListenerOk =
    eventStream.listenerCount(QUOTA_EVENT) >= 1 && eventStream.listenerCount(STATE_EVENT) >= 1;
  check("composerPillListenersOk", quotaListenerOk, {
    quotaUpdated: eventStream.listenerCount(QUOTA_EVENT),
    stateChanged: eventStream.listenerCount(STATE_EVENT),
  });

  let quotaEventDelivered = false;
  if (quotaMode === "ok") {
    quotaEventDelivered = await waitUntil(() => eventStream.count(QUOTA_EVENT) > quotaBaseline, 15_000);
  }
  check(
    "quotaHandled",
    quotaMode === "ok" ? quotaEventDelivered : quotaMode === "quota_failed" ? Boolean(agyPill?.label) : false,
    {
      quotaMode,
      quotaEvents: eventStream.count(QUOTA_EVENT),
      quotaBaseline,
      pillLabel: agyPill?.label,
    },
  );

  const secondPill = pill?.show ? pill.show({ session, screen }) : undefined;
  check("composerPillQuotaRows", quotaMode !== "ok" || Boolean(secondPill?.rows?.length), {
    rows: secondPill?.rows?.length,
  });

  const disableWait = eventStream.waitForNext(SETTINGS_EVENT, 20_000);
  const disableResponse = await invokeLiveRpc("updateSettings", { gui: { quotaPill: false } });
  const disableEvent = await disableWait;
  const disabledPill = pill?.show ? pill.show({ session, screen }) : undefined;
  const disableOk =
    disableResponse?.effective?.gui?.quotaPill === false &&
    Boolean(disableEvent) &&
    disabledPill === undefined;
  check("settingsDisableOk", disableOk, {
    responseQuotaPill: disableResponse?.effective?.gui?.quotaPill,
    changedKeys: disableResponse?.changedKeys,
    eventReceived: Boolean(disableEvent),
    pill: disabledPill,
  });

  const restoreWait = eventStream.waitForNext(SETTINGS_EVENT, 20_000);
  const restoreResponse = await invokeLiveRpc("updateSettings", { gui: { quotaPill: true } });
  const restoreEvent = await restoreWait;
  const restoredVisible = await flushUntil(() => {
    const view = pill?.show ? pill.show({ session, screen }) : undefined;
    return Boolean(view && typeof view.label === "string" && view.label.length > 0);
  }, 20_000);
  const restoredPill = pill?.show ? pill.show({ session, screen }) : undefined;
  const restoreOk =
    restoreResponse?.effective?.gui?.quotaPill === true &&
    Boolean(restoreEvent) &&
    restoredVisible &&
    Boolean(restoredPill?.label);
  check("settingsRestoreOk", restoreOk, {
    responseQuotaPill: restoreResponse?.effective?.gui?.quotaPill,
    changedKeys: restoreResponse?.changedKeys,
    eventReceived: Boolean(restoreEvent),
    pillLabel: restoredPill?.label,
  });

  const resetWait = eventStream.waitForNext(SETTINGS_EVENT, 20_000);
  const resetResponse = await invokeLiveRpc("resetSettings", {});
  const resetEvent = await resetWait;
  const afterReset = await invokeLiveRpc("getSettings", {});
  const resetDefaults =
    afterReset?.overrides &&
    typeof afterReset.overrides === "object" &&
    Object.keys(afterReset.overrides).length === 0 &&
    afterReset.effective.gui.quotaPill === true &&
    afterReset.effective.gui.commands === true &&
    afterReset.effective.tui.commands === true &&
    afterReset.effective.updates.autoCheck === true &&
    afterReset.effective.codeMode.enabled === true &&
    afterReset.effective.mcpForward.enabled === true &&
    afterReset.effective.skills === true &&
    afterReset.effective.worktrees === true &&
    afterReset.effective.quotaBridge.enabled === true &&
    afterReset.effective.quotaBridge.port === 0 &&
    afterReset.quotaBridgePort.port === 0 &&
    afterReset.quotaBridgePort.source === "default" &&
    afterReset.quotaBridgePort.readOnly === false &&
    afterReset.legacyOptionsNotice === undefined;
  check("settingsResetOk", Boolean(resetDefaults), {
    overrides: afterReset?.overrides,
    effective: afterReset?.effective,
    quotaBridgePort: afterReset?.quotaBridgePort,
    legacyOptionsNotice: afterReset?.legacyOptionsNotice,
    changedKeys: resetResponse?.changedKeys,
    requiresRefresh: resetResponse?.requiresRefresh,
    eventReceived: Boolean(resetEvent),
  });

  const resetRenderOk = await flushUntil(() => {
    const layout = renderSettings();
    const portRow = rowByTitle(layout, "Quota Bridge", "Quota bridge port");
    const pillRow = rowByTitle(layout, "Desktop & TUI", "Desktop quota pill");
    return Boolean(portRow?.description?.includes("Automatic ephemeral loopback port")) && pillRow?.children?.checked === true;
  }, 20_000);
  check("settingsResetRenderOk", resetRenderOk, {
    sectionTitles: sectionTitles(renderSettings()),
  });

  let statusRpc: any;
  let statusRpcError: unknown;
  try {
    statusRpc = await invokeLiveRpc("status", {});
  } catch (err) {
    statusRpcError = err;
    recordRuntime("status-rpc", err);
  }
  const statusOk =
    !statusRpcError &&
    typeof statusRpc?.summary === "string" &&
    statusRpc.summary.length > 0 &&
    typeof statusRpc?.markdown === "string" &&
    statusRpc.markdown.includes("## Antigravity Status") &&
    typeof statusRpc?.modelCount === "number" &&
    typeof statusRpc?.block?.kind === "string" &&
    typeof statusRpc?.tui === "object";
  check("statusRpcOk", Boolean(statusOk), statusOk ? {
    summaryLength: statusRpc.summary.length,
    modelCount: statusRpc.modelCount,
    block: statusRpc.block,
    tui: statusRpc.tui,
  } : statusRpcError ? formatError(statusRpcError) : statusRpc);

  const readCommand = (item: any) => (typeof item === "function" ? item() : item);
  const commandItems = commands.map(readCommand);
  const statusCommand = commandItems.find((item) => item?.title === "Antigravity: Show status");
  const quotaCommand = commandItems.find((item) => item?.title === "Antigravity: Show quota");
  check("commandsRegistered", Boolean(statusCommand) && Boolean(quotaCommand), {
    titles: commandItems.map((item) => item?.title),
  });

  let statusCommandError: unknown;
  if (statusCommand?.run) {
    try {
      await statusCommand.run();
    } catch (err) {
      statusCommandError = err;
      recordRuntime("status-command", err);
    }
  }
  const statusDialog = openedDialogs.at(-1);
  const statusMarkdown =
    statusDialog?.tree?.kind === "Dialog" && statusDialog?.tree?.children?.kind === "Markdown"
      ? statusDialog.tree.children.text
      : undefined;
  check(
    "statusCommandOk",
    !statusCommandError &&
      statusDialog?.tree?.kind === "Dialog" &&
      statusDialog?.tree?.title === "Antigravity Status" &&
      typeof statusMarkdown === "string" &&
      statusMarkdown.includes("## Antigravity Status"),
    statusCommandError
      ? formatError(statusCommandError)
      : { title: statusDialog?.tree?.title, markdownLength: statusMarkdown?.length },
  );

  let quotaCommandError: unknown;
  if (quotaCommand?.run) {
    try {
      await quotaCommand.run();
    } catch (err) {
      quotaCommandError = err;
      recordRuntime("quota-command", err);
    }
  }
  const quotaDialog = openedDialogs.at(-1);
  const quotaContent =
    quotaDialog?.tree?.kind === "Dialog" && quotaDialog?.tree?.children?.kind === "Code"
      ? quotaDialog.tree.children.content
      : undefined;
  const quotaErrorToast = toasts.find((toast) => toast?.title === "Antigravity Quota" && toast?.variant === "error");
  const quotaDialogOk =
    quotaDialog?.tree?.kind === "Dialog" &&
    quotaDialog?.tree?.title === "Antigravity Quota" &&
    typeof quotaContent === "string" &&
    quotaContent.includes("%");
  const quotaCommandOk = !quotaCommandError && (quotaDialogOk || Boolean(quotaErrorToast));
  check("quotaCommandOk", quotaCommandOk, {
    hasDialog: Boolean(quotaContent),
    title: quotaDialog?.tree?.title,
    contentLength: quotaContent?.length,
    hasPercent: typeof quotaContent === "string" && quotaContent.includes("%"),
    errorToast: quotaErrorToast,
  });

  const rpcEventTypes = [SETTINGS_EVENT, QUOTA_EVENT, STATE_EVENT];
  check(
    "sseEventCoverage",
    eventStream.count("server.connected") > 0 &&
      eventStream.count(SETTINGS_EVENT) > 0 &&
      (quotaMode !== "ok" || eventStream.count(QUOTA_EVENT) > 0) &&
      rpcEventTypes.every((type) => eventStream.listenerCount(type) >= 1),
    {
      receivedTypes: eventStream.receivedTypes(),
      settingsChangedCount: eventStream.count(SETTINGS_EVENT),
      quotaUpdatedCount: eventStream.count(QUOTA_EVENT),
      stateChangedCount: eventStream.count(STATE_EVENT),
    },
  );
  summary.sse = {
    receivedTypes: eventStream.receivedTypes(),
    counts: {
      settingsChanged: eventStream.count(SETTINGS_EVENT),
      quotaUpdated: eventStream.count(QUOTA_EVENT),
      stateChanged: eventStream.count(STATE_EVENT),
      serverConnected: eventStream.count("server.connected"),
    },
    listeners: {
      settingsChanged: eventStream.listenerCount(SETTINGS_EVENT),
      quotaUpdated: eventStream.listenerCount(QUOTA_EVENT),
      stateChanged: eventStream.listenerCount(STATE_EVENT),
    },
  };
} catch (err) {
  recordRuntime("main", err);
} finally {
  if (typeof cleanupFunction === "function") {
    try {
      const result = cleanupFunction();
      if (result && typeof result.then === "function") await result;
      cleanupRan = true;
    } catch (err) {
      recordCleanup("setup-cleanup", err);
    }
  } else {
    cleanupRan = true;
  }

  pluginAbort?.abort();
  let sseClosed = false;
  if (eventStream) {
    try {
      await eventStream.close();
      sseClosed = true;
    } catch (err) {
      recordCleanup("sse-close", err);
    }
  }

  await sleep(400);

  let evictStatus: number | undefined;
  let evictOk = false;
  if (server && paths) {
    try {
      const url = new URL("/api/debug/location", server.baseUrl);
      url.searchParams.set("location[directory]", paths.wsDir);
      const response = await fetch(url, {
        method: "DELETE",
        headers: { Authorization: server.authHeader },
        signal: AbortSignal.timeout(10_000),
      });
      evictStatus = response.status;
      await response.body?.cancel().catch(() => {});
      evictOk = response.status === 204 || response.status === 404;
    } catch (err) {
      recordCleanup("evict-location", err);
    }
  }

  let serverStopped = false;
  if (server) {
    try {
      serverStopped = await stopServer(server);
    } catch (err) {
      recordCleanup("stop-server", err);
    }
  }

  let runRootRemoved = false;
  if (paths) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        rmSync(paths.runRoot, { recursive: true, force: true });
      } catch {
        // Retry while the isolated server releases its files.
      }
      if (!existsSync(paths.runRoot)) {
        runRootRemoved = true;
        break;
      }
      await sleep(300);
    }
  }

  await sleep(300);

  const runtimeErrorCount = runtimeErrors.length;
  const unhandledCount = unhandledRejections.length;
  const cleanupOk =
    cleanupRan && sseClosed && evictOk && serverStopped && runRootRemoved && cleanupErrors.length === 0;
  check("cleanupOk", cleanupOk, {
    cleanupRan,
    sseClosed,
    evictStatus,
    evictOk,
    serverStopped,
    runRootRemoved,
    cleanupErrors,
  });
  check("zeroRuntimeErrors", runtimeErrorCount === 0, runtimeErrors.slice(0, 20));
  check("zeroUnhandledRejections", unhandledCount === 0, unhandledRejections.slice(0, 20));

  summary.cleanup = {
    cleanupRan,
    sseClosed,
    evictStatus,
    evictOk,
    serverPid: server?.pid,
    serverStopped,
    runRoot: paths?.runRoot,
    runRootRemoved,
    cleanupErrors,
  };
  summary.runtimeErrors = runtimeErrorCount;
  summary.unhandledRejections = unhandledCount;
  summary.settingsPageOk = Boolean(checks.settingsPageRegistered && checks.settingsPageRender);
  summary.settingsSyncOk = Boolean(checks.settingsRpcOk && checks.settingsSyncMatches);
  summary.sseSettingsChangedOk = Boolean(checks.settingsDisableOk && checks.settingsRestoreOk);
  summary.composerPillOk = Boolean(checks.composerPillHidesNonAgy && checks.composerPillShowsAgy);
  summary.cleanupOk = cleanupOk;
  summary.errors = [
    ...assertionErrors,
    ...runtimeErrors,
    ...unhandledRejections,
    ...cleanupErrors,
  ].slice(0, 100);
  summary.ok =
    Object.values(checks).every(Boolean) && runtimeErrorCount === 0 && unhandledCount === 0;
  summary.runtimeErrorMessages = runtimeErrors.slice(0, 20);
  summary.unhandledRejectionMessages = unhandledRejections.slice(0, 20);
  summary.durationMs = Date.now() - startedAt;
}

console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);

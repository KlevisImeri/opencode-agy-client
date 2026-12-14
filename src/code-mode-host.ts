import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "@opencode/plugin";
import { terminateProcessTree } from "./binary.js";
import {
  CODE_MODE_MAX_FILE_BYTES,
  CODE_MODE_MAX_OUTPUT_BYTES,
  CODE_MODE_MAX_TOOL_CALLS,
  CODE_MODE_SERVER_NAME,
  CODE_MODE_TIMEOUT_MS,
  CODE_MODE_TOOL_NAME,
  normalizeCodeModeOptions,
  parseClampedTimeoutMs,
  resolveCodeModeMcpTargets,
  resolveNodeBinary,
  resolveValidatedProxiedMcpCwd,
  type AcpHttpMcpServer,
  type CodeModeOptions,
  type CodeModeProxiedMcpTarget,
  type NormalizedCodeModeOptions,
} from "./code-mode-config.js";
import {
  LoopbackMcpHttpServer,
  MCP_SERVER_VERSION,
  RpcError,
  assertCapabilityActive,
  createNdjsonLineParser,
  dispatchMcpRpc,
  mcpObjectSchema,
  mcpTextResult,
  normalizePathKey,
  type McpSessionCapability,
} from "./mcp-http.js";
import { ACP_PROVIDER_ID } from "./prompt-guard.js";
import { buildSanitizedEnv, isPathInsideRoot, scrubSecrets } from "./security.mjs";
import { normalizeRecordedWorktrees } from "./worktree-bridge.js";

const WORKER_PATH = fileURLToPath(new URL("./code-mode-mcp.mjs", import.meta.url));
const OPENCODE_NAMESPACE = "opencode";
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXECUTIONS = 4;
const MAX_SEARCH_RESULTS = 50;
const MCP_IDLE_TIMEOUT_MS = 5 * 60_000;
const REAPER_INTERVAL_MS = 60_000;
const ALLOWED_MODEL_TYPES = new Set(["chat", "image", "video", "decision"]);
const SECRET_ENV_KEY_RE = /(?:key|token|secret|pass|pwd|auth|credential|cookie|private|bearer|session)/i;

const MUTATING_TOOL_WORDS = new Set([
  "create", "delete", "del", "remove", "rm", "destroy", "purge", "truncate", "update", "write", "edit", "patch", "save",
  "run", "interact", "stop", "feedback", "set", "put", "post", "send", "execute", "exec", "eval", "spawn", "click",
  "fill", "press", "navigate", "upload", "deploy", "install", "kill", "cancel", "reset", "clear", "drop", "modify",
  "agent", "crawl", "submit", "start", "launch", "trigger", "schedule", "import", "export", "sync", "publish", "login",
  "auth", "add", "append", "insert", "upsert", "replace", "rename", "move", "merge", "commit", "push", "approve",
  "reject", "revoke", "grant", "shell", "sql", "chown", "chmod", "mkdir", "touch", "mv", "copy", "archive",
  "rollback", "revert", "mutate", "charge", "refund",
]);

const SAFE_READ_ONLY_TOOL_WORDS = new Set([
  "get", "list", "read", "search", "find", "fetch", "describe", "inspect", "check", "status", "resolve", "geocode",
  "explore", "analyze", "suggest", "scrape", "map", "crawl", "extract", "lookup", "view", "show", "count", "stats",
  "info", "ping", "health", "help", "docs", "schema", "diff", "log", "history", "tree", "grep", "glob", "ls", "cat",
  "head", "tail", "reverse",
]);

type CodeModeOpenCodeContext = Partial<Pick<Plugin.Context, "model" | "provider" | "worktree" | "websearch" | "permission">> & {
  readonly projectID?: string;
  readonly isWebsearchDisabled?: () => boolean;
};

interface SessionCapability extends McpSessionCapability { cwd: string; }
interface McpToolRecord { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown>; }
interface CodeModeDiagnostic { readonly kind: string; readonly message: string; readonly location?: { readonly line: number; readonly column: number }; readonly suggestions?: readonly string[]; }

class CodeModeDiagnosticError extends Error {
  constructor(readonly diagnostic: CodeModeDiagnostic, readonly logs?: readonly string[], readonly logsTruncated?: boolean) {
    super(diagnostic.message);
    this.name = "CodeModeDiagnosticError";
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const nonEmptyStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const formatError = (error: unknown, secrets?: Iterable<string>) => scrubSecrets(error instanceof Error ? error.message : String(error), secrets).slice(0, 4_000);

function optIntArg(raw: unknown, label: string, def: number, min: number, max: number, requireInteger = false): number {
  if (raw === undefined) return def;
  const ok = typeof raw === "number" && (requireInteger ? Number.isInteger(raw) : Number.isFinite(raw));
  if (!ok || (requireInteger && (raw < min || raw > max))) {
    throw new TypeError(`${label} must be ${requireInteger ? `an integer between ${min} and ${max}` : "a finite integer"}`);
  }
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

function collectEnvSecrets(env: Readonly<Record<string, string>> | undefined): string[] {
  if (!env) return [];
  return Object.entries(env)
    .filter(([k, v]) => typeof v === "string" && v.length >= 6 && SECRET_ENV_KEY_RE.test(k))
    .map(([, v]) => v);
}

function assertObjectWithKeys(raw: unknown, label: string, allowed: readonly string[]): Record<string, unknown> {
  if (raw !== undefined && !isPlainObject(raw)) throw new TypeError(`${label} input must be an object`);
  const args = (raw ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new TypeError(`Unknown ${label} argument: ${key}`);
  }
  return args;
}

function summarizeInputSchema(schema: Record<string, unknown>): Record<string, string> {
  const props = schema?.properties;
  if (!isPlainObject(props)) return {};
  const describe = (d: any): string => !d || typeof d !== "object" ? "unknown"
    : Array.isArray(d.enum) && d.enum.length > 0 ? `enum(${d.enum.slice(0, 5).map((v: unknown) => JSON.stringify(v)).join("|")}${d.enum.length > 5 ? "|..." : ""})`
    : Array.isArray(d.type) ? d.type.join(" | ")
    : d.type === "array" ? (d.items ? `array<${describe(d.items)}>` : "array")
    : Array.isArray(d.anyOf) ? d.anyOf.slice(0, 3).map(describe).join(" | ")
    : Array.isArray(d.oneOf) ? d.oneOf.slice(0, 3).map(describe).join(" | ")
    : typeof d.type === "string" ? d.type : "any";
  const req = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === "string") : []);
  return Object.fromEntries(Object.entries(props).map(([k, d]) => [k, req.has(k) ? `${describe(d)} (required)` : describe(d)]));
}

function isReadOnlyMcpTool(tool: { readonly name?: unknown; readonly annotations?: { readonly readOnlyHint?: unknown; readonly destructiveHint?: unknown } }): boolean {
  const name = nonEmptyStr(tool?.name) ?? "";
  if (!name || tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false) return false;
  if (tool.annotations?.readOnlyHint === true) return true;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return !words.some((w) => MUTATING_TOOL_WORDS.has(w)) && words.some((w) => SAFE_READ_ONLY_TOOL_WORDS.has(w));
}

function extractMcpCallResultValue(rawResult: any, secrets?: Iterable<string>): unknown {
  const texts = (Array.isArray(rawResult?.content) ? rawResult.content : [])
    .filter((i: any) => i !== undefined)
    .map((i: any) => (i?.type === "text" && typeof i.text === "string" ? i.text : JSON.stringify(i)));
  const combined = scrubSecrets(texts.join("\n"), secrets);
  if (rawResult?.isError === true) throw new Error(combined || "MCP tool returned an error");
  if (rawResult?.structuredContent !== undefined) return JSON.parse(scrubSecrets(JSON.stringify(rawResult.structuredContent), secrets));
  if (texts.length === 1) {
    const t = combined.trim();
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try { return JSON.parse(t); } catch {}
    }
  }
  return combined;
}

function resolveStdioSpawn(command: string, args: readonly string[]): { readonly command: string; readonly args: readonly string[] } {
  if (process.platform === "win32" && ["npx", "npx.cmd"].includes(path.basename(command).toLowerCase())) {
    try {
      const nodeBin = resolveNodeBinary();
      const npxCli = path.join(path.dirname(nodeBin), "node_modules", "npm", "bin", "npx-cli.js");
      if (fs.existsSync(npxCli)) return { command: nodeBin, args: [npxCli, ...args] };
    } catch {}
  }
  return { command, args };
}

function proxiedTargetSignature(t: CodeModeProxiedMcpTarget): string {
  const env = Object.entries(t.env ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const { type, name, command, args, cwd, startupTimeoutMs, catalogTimeoutMs, executionTimeoutMs } = t;
  return JSON.stringify({ type, name, command, args: Array.isArray(args) ? args : [], env, cwd: cwd ?? null, startupTimeoutMs: startupTimeoutMs ?? null, catalogTimeoutMs: catalogTimeoutMs ?? null, executionTimeoutMs: executionTimeoutMs ?? null });
}

class StdioMcpProxyClient {
  private readonly pending = new Map<number, { readonly resolve: (v: unknown) => void; readonly reject: (e: Error) => void; readonly timer: ReturnType<typeof setTimeout> }>();
  private nextId = 1;
  private stderrTail = "";
  private closed = false;
  private toolsStale = false;
  private toolsGeneration = 0;
  private toolsRefreshPromise?: Promise<void>;
  private readonly envSecrets: readonly string[];
  lastUsedAt = Date.now();
  tools: readonly McpToolRecord[] = [];
  allowedNames: ReadonlySet<string> = new Set();

  private constructor(
    readonly target: CodeModeProxiedMcpTarget,
    private readonly proc: ChildProcessWithoutNullStreams,
    maxTransportBytes: number,
    onExit: () => void,
  ) {
    this.envSecrets = collectEnvSecrets(target.env);
    for (const s of [proc.stdin, proc.stdout, proc.stderr]) s.on("error", () => {});
    const parser = createNdjsonLineParser(
      (line) => {
        let msg: any;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg?.id == null) { if (msg?.method === "notifications/tools/list_changed") this.invalidateTools(); return; }
        if (typeof msg.method === "string") {
          if (!this.closed && proc.stdin.writable) {
            try { proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } })}\n`); } catch {}
          }
          return;
        }
        const entry = this.pending.get(Number(msg.id));
        if (!entry) return;
        this.pending.delete(Number(msg.id));
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(scrubSecrets(String(msg.error?.message ?? "MCP error"), this.envSecrets)));
        else entry.resolve(msg.result);
      },
      { maxBytes: maxTransportBytes, onOverflow: () => { this.failClosed(`MCP server "${target.name}" response exceeded ${maxTransportBytes}-byte limit`, onExit); void terminateProcessTree(proc, 0); } },
    );
    proc.stderr.on("data", (c: Buffer) => { this.stderrTail = `${this.stderrTail}${c.toString("utf8")}`.slice(-4_000); });
    proc.stdout.on("data", (c: Buffer) => parser.push(c));
    proc.on("error", (err) => this.failClosed(scrubSecrets(`${target.name} process error: ${err.message}`, this.envSecrets), onExit));
    proc.on("exit", (code, signal) => {
      const tail = scrubSecrets(this.stderrTail.trim().split("\n").at(-1) ?? "", this.envSecrets);
      this.failClosed(`${target.name} exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`, onExit);
    });
  }

  private getStartupTimeoutMs = () => parseClampedTimeoutMs(this.target.startupTimeoutMs) ?? 30_000;
  private getCatalogTimeoutMs = () => parseClampedTimeoutMs(this.target.catalogTimeoutMs) ?? this.getStartupTimeoutMs();

  private failClosed(reason: string, onExit?: () => void): void {
    this.closed = true;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error(reason)); }
    this.pending.clear();
    onExit?.();
  }

  private applyTools(listed: { readonly tools?: unknown } | undefined, startGen: number): void {
    const tools: McpToolRecord[] = [];
    const allowedNames = new Set<string>();
    for (const item of Array.isArray(listed?.tools) ? listed.tools : []) {
      if (!item || typeof item !== "object" || !isReadOnlyMcpTool(item as any)) continue;
      const name = String((item as any).name).trim();
      if (allowedNames.has(name)) continue;
      allowedNames.add(name);
      const inputSchema: Record<string, unknown> = isPlainObject((item as any).inputSchema) ? { ...(item as any).inputSchema } : { type: "object", properties: {} };
      delete inputSchema.$schema;
      tools.push({ name, description: typeof (item as any).description === "string" ? scrubSecrets((item as any).description, this.envSecrets).slice(0, 1_500) : "", inputSchema });
    }
    this.tools = tools;
    this.allowedNames = allowedNames;
    this.lastUsedAt = Date.now();
    if (this.toolsGeneration === startGen) this.toolsStale = false;
  }

  invalidateTools(): void { this.toolsStale = true; this.toolsGeneration += 1; }

  async ensureToolsFresh(maxTimeoutMs?: number): Promise<void> {
    while (this.toolsStale) {
      if (this.toolsRefreshPromise) { await this.toolsRefreshPromise; continue; }
      const startGen = this.toolsGeneration, base = this.getCatalogTimeoutMs();
      const timeout = maxTimeoutMs !== undefined ? Math.min(base, parseClampedTimeoutMs(maxTimeoutMs) ?? base) : base;
      const refresh = (async () => this.applyTools((await this.request("tools/list", {}, timeout)) as { readonly tools?: unknown }, startGen))()
        .finally(() => { if (this.toolsRefreshPromise === refresh) this.toolsRefreshPromise = undefined; });
      this.toolsRefreshPromise = refresh;
      await refresh;
    }
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closed || !this.proc.stdin.writable) return Promise.reject(new Error(`MCP server "${this.target.name}" is closed`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const failWrite = (err: unknown) => {
        const e = this.pending.get(id);
        if (!e) return;
        this.pending.delete(id);
        clearTimeout(e.timer);
        e.reject(new Error(scrubSecrets(`${this.target.name} stdin write failed: ${err instanceof Error ? err.message : String(err)}`, this.envSecrets)));
      };
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP request ${this.target.name}.${method} timed out after ${timeoutMs}ms`)); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try { this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (err) => { if (err) failWrite(err); }); }
      catch (err) { failWrite(err); }
    });
  }

  static async connect(target: CodeModeProxiedMcpTarget, maxTransportBytes: number, onExit: (client: StdioMcpProxyClient) => void, baseDir?: string): Promise<StdioMcpProxyClient> {
    const resolved = resolveStdioSpawn(target.command, target.args);
    const proc = spawn(resolved.command, [...resolved.args], {
      cwd: target.cwd !== undefined ? resolveValidatedProxiedMcpCwd(target.cwd, baseDir) : os.tmpdir(),
      windowsHide: true, shell: false, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"],
      env: buildSanitizedEnv(process.env, target.env) as NodeJS.ProcessEnv,
    });
    const client = new StdioMcpProxyClient(target, proc, maxTransportBytes, () => onExit(client));
    try {
      await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "opencode-agy-client-code-mode", version: MCP_SERVER_VERSION } }, client.getStartupTimeoutMs());
      if (proc.stdin.writable && !client.closed) proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const initialGen = client.toolsGeneration;
      client.applyTools((await client.request("tools/list", {}, client.getCatalogTimeoutMs())) as { readonly tools?: unknown }, initialGen);
      if (client.toolsGeneration !== initialGen) client.toolsStale = true;
      return client;
    } catch (error) {
      await terminateProcessTree(proc, 0).catch(() => {});
      throw error;
    }
  }

  async callTool(toolName: string, args: unknown, timeoutMs: number): Promise<unknown> {
    this.lastUsedAt = Date.now();
    const raw = await this.request("tools/call", { name: toolName, arguments: args ?? {} }, timeoutMs);
    this.lastUsedAt = Date.now();
    return extractMcpCallResultValue(raw, this.envSecrets);
  }

  async close(): Promise<void> {
    this.failClosed(`MCP server "${this.target.name}" was closed`);
    await terminateProcessTree(this.proc, 250).catch(() => {});
    for (const s of [this.proc.stdin, this.proc.stdout, this.proc.stderr]) { try { (s as { destroy?: () => void }).destroy?.(); } catch {} }
  }
}

export class CodeModeHost {
  private limits: NormalizedCodeModeOptions;
  private readonly server: LoopbackMcpHttpServer<SessionCapability>;
  private readonly activeWorkers = new Map<string, Set<ChildProcess>>();
  private readonly pendingTerminations = new Set<Promise<void>>();
  private activeExecutions = 0;
  private readonly executionWaiters: Array<{ readonly sessionID: string; readonly resolve: () => void; readonly reject: (e: Error) => void; readonly cleanup: () => void }> = [];
  private readonly proxiedClients = new Map<string, StdioMcpProxyClient>();
  private readonly proxiedConnectLocks = new Map<string, { readonly promise: Promise<StdioMcpProxyClient>; readonly signature: string; stale: boolean }>();
  private reaperTimer?: ReturnType<typeof setInterval>;
  private lastResolvedNodeBinary?: string;
  private disposePromise?: Promise<void>;
  private websearchStateInitialized = false;
  private websearchEnabled = false;
  private websearchProviders: Array<{ readonly id: string; readonly name: string }> = [];

  constructor(
    private readonly defaultCwd: string,
    rawOptions: CodeModeOptions | undefined,
    private readonly getOpenCodeMcpServers: () => ReadonlyArray<readonly [string, any]>,
    private readonly openCodeCtx?: CodeModeOpenCodeContext,
    private readonly getSessionAgent?: (sessionID: string) => string | undefined,
  ) {
    this.limits = normalizeCodeModeOptions(rawOptions);
    this.server = new LoopbackMcpHttpServer<SessionCapability>({
      label: "CodeModeHost",
      maxBodyBytes: MAX_HTTP_BODY_BYTES,
      formatError: (error) => formatError(error, this.collectProxiedEnvSecrets()),
      onRpc: (cap, message, signal) => this.handleRpc(cap, message, signal),
    });
    this.reaperTimer = setInterval(() => {
      if (this.server.disposed) return;
      const now = Date.now();
      for (const [name, client] of this.proxiedClients) {
        if (now - client.lastUsedAt >= MCP_IDLE_TIMEOUT_MS) {
          this.proxiedClients.delete(name);
          void client.close().catch(() => {});
        }
      }
    }, REAPER_INTERVAL_MS);
    this.reaperTimer.unref?.();
  }

  get workerPath(): string { return WORKER_PATH; }
  get nodeBinary(): string | undefined { return this.lastResolvedNodeBinary; }
  getProxiedMcpNames(): string[] { return this.limits.enabled ? this.resolveMcpTargets().map((t) => t.name) : []; }
  updateOptions(rawOptions: CodeModeOptions | undefined): void { this.limits = normalizeCodeModeOptions(rawOptions); }
  getOpenCodeToolNames(): string[] { return this.getOpenCodeVirtualTools().map((t) => t.name); }
  getDiagnostics(): { readonly connectedMcps: string[]; readonly activeExecutions: number } {
    return { connectedMcps: [...this.proxiedClients.keys()], activeExecutions: this.activeExecutions };
  }

  private isWebsearchDisabledByHost = () => this.openCodeCtx?.isWebsearchDisabled?.() === true;
  private isWebsearchApiReady = () => !this.isWebsearchDisabledByHost() && typeof this.openCodeCtx?.websearch?.query === "function" && typeof this.openCodeCtx?.permission?.assert === "function";
  private isWebsearchEnabledNow = () => this.websearchEnabled && this.isWebsearchApiReady();
  private resolveMcpTargets = () => resolveCodeModeMcpTargets(this.getOpenCodeMcpServers(), this.limits);
  private collectProxiedEnvSecrets = () => this.resolveMcpTargets().flatMap((t) => collectEnvSecrets(t.env));

  async refreshWebsearchState(directory = this.defaultCwd): Promise<boolean> {
    this.websearchStateInitialized = true;
    const ws = this.openCodeCtx?.websearch;
    const reset = () => { this.websearchEnabled = false; this.websearchProviders = []; return false; };
    if (!this.isWebsearchApiReady() || typeof ws?.providers !== "function") return reset();
    try {
      const raw = await ws.providers({ location: { directory } });
      if (this.isWebsearchDisabledByHost()) return reset();
      const providers: Array<{ readonly id: string; readonly name: string }> = [];
      const seen = new Set<string>();
      for (const item of raw.data) {
        const id = nonEmptyStr((item as any)?.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        providers.push({ id, name: nonEmptyStr((item as any)?.name) ?? id });
      }
      this.websearchProviders = providers;
      this.websearchEnabled = providers.length > 0;
      return this.websearchEnabled;
    } catch {
      return reset();
    }
  }

  private getOpenCodeVirtualTools(): McpToolRecord[] {
    const tools: McpToolRecord[] = [];
    const intProp = (minimum: number, maximum: number | undefined, description: string) =>
      ({ type: "integer", minimum, ...(maximum !== undefined ? { maximum } : {}), description });
    if (typeof this.openCodeCtx?.model?.list === "function") {
      tools.push({
        name: "models",
        description:
          "Search the models available to use. Use this to turn a model name the user mentions into an exact reference (providerID/modelID and optional #variant) for a tool that takes a model. Check your own provider first. Prefer the standard offering unless the user explicitly requests another tier. Use the listed pricing to compare costs when available; missing pricing does not mean free.",
        inputSchema: mcpObjectSchema({
          query: { type: "string", description: "Text to search for in model names and IDs." },
          provider: { type: "string", description: "Provider ID or name to filter by." },
          type: { type: "string", enum: ["chat", "image", "video", "decision"], description: 'Which kind of model to list. Defaults to "chat".' },
          all: { type: "boolean", description: "Include older and deprecated versions of each model family. Defaults to false." },
          limit: intProp(1, 100, "Maximum number of models to return. Defaults to 20."),
          offset: intProp(0, undefined, "Number of models to skip for paging. Defaults to 0."),
        }),
      });
    }
    if (typeof this.openCodeCtx?.worktree?.list === "function" && nonEmptyStr(this.openCodeCtx.projectID)) {
      tools.push({ name: "worktree_list", description: "List a repository's worktrees.", inputSchema: mcpObjectSchema({}) });
    }
    if (this.isWebsearchEnabledNow()) {
      const hint = this.websearchProviders.length > 0 ? ` Available providers: ${this.websearchProviders.map((p) => p.id).join(", ")}.` : "";
      tools.push({
        name: "websearch",
        description: `Search the web via OpenCode's configured websearch provider and return structured results ({ providerID, results: [{ url, title?, content?, published?, truncated? }] }). Use inside execute for multi-query or search-then-fetch scripts; use native search_web for quick single lookups.${hint}`,
        inputSchema: mcpObjectSchema({
          query: { type: "string", description: "Web search query text." },
          providerID: { type: "string", description: "Optional OpenCode websearch provider ID override." },
          limit: intProp(1, 20, "Maximum number of results to return. Defaults to 10."),
          maxContentChars: intProp(100, 20000, "Maximum characters per result content snippet. Defaults to 4000."),
        }, ["query"]),
      });
    }
    return tools;
  }

  private getAllNamespaceNames(): string[] {
    const names = this.getOpenCodeVirtualTools().length > 0 ? [OPENCODE_NAMESPACE] : [];
    return [...names, ...this.resolveMcpTargets().map((t) => t.name)];
  }

  async buildMcpServer(sessionID: string, cwd: string): Promise<AcpHttpMcpServer | undefined> {
    if (!this.limits.enabled) return undefined;
    if (this.server.disposed) throw new Error("Code Mode server has been shut down");
    if (!fs.existsSync(WORKER_PATH)) throw new Error(`opencode-agy-client Code Mode worker is missing: ${WORKER_PATH}`);
    const resolvedRoot = path.resolve(this.defaultCwd);
    const resolvedCwd = path.resolve(cwd);
    if (!isPathInsideRoot(resolvedRoot, resolvedCwd) || (fs.existsSync(resolvedRoot) && fs.existsSync(resolvedCwd) && !isPathInsideRoot(fs.realpathSync(resolvedRoot), fs.realpathSync(resolvedCwd)))) {
      throw new Error(`Code Mode working directory is outside the workspace root: ${cwd}`);
    }
    if (!this.lastResolvedNodeBinary) this.lastResolvedNodeBinary = resolveNodeBinary();
    if (!this.websearchStateInitialized) await this.refreshWebsearchState(resolvedCwd);
    return this.server.issueSessionServer({
      serverName: CODE_MODE_SERVER_NAME,
      sessionID,
      canReuse: (existing) => normalizePathKey(existing.cwd) === normalizePathKey(resolvedCwd),
      create: (base) => ({ ...base, cwd: resolvedCwd }),
    });
  }

  private rejectWaiters(reason: string, sessionID?: string): void {
    for (let i = this.executionWaiters.length - 1; i >= 0; i -= 1) {
      if (sessionID !== undefined && this.executionWaiters[i].sessionID !== sessionID) continue;
      const [w] = this.executionWaiters.splice(i, 1);
      w.cleanup();
      w.reject(new Error(reason));
    }
  }

  async revokeSession(sessionID: string): Promise<void> {
    this.server.capabilities.delete(sessionID);
    this.rejectWaiters("Code Mode session was revoked", sessionID);
    const workers = this.activeWorkers.get(sessionID);
    if (!workers) return;
    this.activeWorkers.delete(sessionID);
    await Promise.allSettled([...workers].map((w) => terminateProcessTree(w, 0)));
  }

  private assertSessionCapabilityActive(cap: SessionCapability): void {
    assertCapabilityActive(this.server, cap, () => new Error("Code Mode server has been shut down"), () => new Error("Code Mode session was revoked"));
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    if (this.reaperTimer) { clearInterval(this.reaperTimer); this.reaperTimer = undefined; }
    this.rejectWaiters("Code Mode server has been shut down");
    const serverDispose = this.server.dispose();
    const allWorkers = [...this.activeWorkers.values()].flatMap((set) => [...set]);
    this.activeWorkers.clear();
    const clients = [...this.proxiedClients.values()];
    this.proxiedClients.clear();
    for (const lock of this.proxiedConnectLocks.values()) lock.stale = true;
    this.proxiedConnectLocks.clear();
    this.disposePromise = Promise.allSettled([
      ...allWorkers.map((w) => terminateProcessTree(w, 0)),
      ...this.pendingTerminations,
      ...clients.map((c) => c.close()),
      serverDispose,
    ]).then(() => undefined);
    return this.disposePromise;
  }

  private getNamespaceDescription(proxiedNames: readonly string[], forTool: boolean): string {
    const oc = this.getOpenCodeToolNames();
    const ocList = oc.map((t) => `tools.opencode.${t}`).join(", ");
    if (forTool) {
      const ocDesc = oc.length > 0 ? ` Read-only OpenCode namespace (${OPENCODE_NAMESPACE}): ${ocList} (discoverable via search({ namespace: "opencode" })).` : "";
      const mcpDesc = proxiedNames.length > 0
        ? ` Proxied read-only MCP namespaces: ${proxiedNames.join(", ")}. Call await search({ query?, server?, namespace?, tool?, includeSchema?, limit? }) (compact params by default; pass tool or includeSchema: true for full JSON Schema), then await tools.<server>.<tool>(input) (use bracket notation for hyphens, e.g. tools["osm-mcp-server"]).`
        : "";
      return ocDesc + mcpDesc;
    }
    const ocPart = oc.length > 0 ? ` Read-only OpenCode tools are available under \`tools.opencode\` (${ocList}).` : "";
    const wsPart = oc.includes("websearch") ? " For web search, use tools.opencode.websearch inside execute for multi-query or search-then-fetch scripts, and native search_web for quick single lookups." : "";
    const mcpPart = proxiedNames.length > 0 ? ` It also reaches proxied read-only OpenCode MCP servers (${proxiedNames.join(", ")}): call await search({ query?, server?, namespace?, tool?, includeSchema?, limit? }) then await tools.<server>.<tool>(args).` : "";
    return `${ocPart}${wsPart}${mcpPart}`;
  }

  private buildInstructions(proxiedNames: readonly string[]): string {
    return `Prefer the \`${CODE_MODE_SERVER_NAME}\` MCP server's \`${CODE_MODE_TOOL_NAME}\` tool for read-only workspace discovery (tools.glob, tools.grep), reading 2 or more files or extracting and filtering slices from large files (tools.read), and web fetches (tools.webfetch).${this.getNamespaceDescription(proxiedNames, false)} Combine independent read-only calls in one script with Promise.allSettled and return a compact JSON-serializable summary.`;
  }

  private buildToolDefinition(proxiedNames: readonly string[]) {
    return {
      name: CODE_MODE_TOOL_NAME,
      title: "Code Mode",
      description:
        "Execute read-only JavaScript for batched file exploration, aggregation, and web/MCP lookup. Use `return` to produce a compact JSON-serializable value. " +
        "Workspace tools: await tools.read({ path, offset?, limit? }) -> { path, content, totalLines, truncated }; " +
        "await tools.glob({ pattern, path?, includeStats?, sortBy? }) -> { files, truncated }; " +
        "await tools.grep({ pattern, path?, include?, limit?, caseSensitive?, literal?, filesOnly?, contextLines?, maxMatchesPerFile? }) -> { matches | files, truncated }; " +
        `await tools.webfetch({ url, timeoutMs?, format?: "markdown" | "text" | "raw" | "json", maxChars? }) -> { url, status, contentType, content | json, truncated } (defaults to "markdown").${this.getNamespaceDescription(proxiedNames, true)} File access stays inside the workspace; shell, edit, write, process, credential, and session administration access are unavailable.`,
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        ...mcpObjectSchema({
          code: { type: "string", description: "JavaScript async body. Example: const { files } = await tools.glob({ pattern: '**/*.ts', path: 'src' }); const first = files[0] ? await tools.read({ path: files[0], limit: 40 }) : null; return { count: files.length, first };" },
        }, ["code"]),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    };
  }

  private formatToolResult(payload: unknown, isError = false) {
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text, "utf8") > CODE_MODE_MAX_OUTPUT_BYTES) {
      return mcpTextResult(JSON.stringify({ error: `Code Mode result exceeds the ${CODE_MODE_MAX_OUTPUT_BYTES}-byte output limit` }), true);
    }
    return mcpTextResult(scrubSecrets(text, this.collectProxiedEnvSecrets()), isError);
  }

  private trackTermination(p: Promise<unknown>): Promise<void> {
    const wrapped = p.catch(() => {}).then(() => undefined);
    this.pendingTerminations.add(wrapped);
    void wrapped.finally(() => this.pendingTerminations.delete(wrapped));
    return wrapped;
  }

  private closeClientAsync(client: StdioMcpProxyClient): Promise<void> {
    return this.trackTermination(client.close());
  }

  async reconcileProxiedClients(): Promise<void> {
    const desired = new Map(this.resolveMcpTargets().map((t) => [t.name, proxiedTargetSignature(t)]));
    const closing: Promise<void>[] = [];
    for (const [name, client] of this.proxiedClients) {
      const sig = client.target ? proxiedTargetSignature(client.target) : undefined;
      if (!desired.has(name) || (sig !== undefined && sig !== desired.get(name))) {
        this.proxiedClients.delete(name);
        closing.push(this.closeClientAsync(client));
      }
    }
    for (const [name, lock] of this.proxiedConnectLocks) {
      if (!desired.has(name) || lock.signature !== desired.get(name)) { lock.stale = true; this.proxiedConnectLocks.delete(name); }
    }
    if (closing.length > 0) await Promise.allSettled(closing);
  }

  invalidateProxiedToolList(serverName?: string): void {
    const trimmed = nonEmptyStr(serverName);
    if (trimmed) { this.proxiedClients.get(trimmed)?.invalidateTools?.(); return; }
    for (const c of this.proxiedClients.values()) c.invalidateTools?.();
  }

  private async getOrConnectProxiedClient(target: CodeModeProxiedMcpTarget): Promise<StdioMcpProxyClient> {
    if (this.server.disposed) throw new Error("CodeModeHost disposed");
    const sig = proxiedTargetSignature(target), existing = this.proxiedClients.get(target.name);
    if (existing) {
      if (!existing.target || proxiedTargetSignature(existing.target) === sig) { existing.lastUsedAt = Date.now(); return existing; }
      this.proxiedClients.delete(target.name);
      await this.closeClientAsync(existing);
      if (this.server.disposed) throw new Error("CodeModeHost disposed");
    }
    const inflight = this.proxiedConnectLocks.get(target.name);
    if (inflight) {
      if (!inflight.stale && inflight.signature === sig) return inflight.promise;
      inflight.stale = true;
      this.proxiedConnectLocks.delete(target.name);
    }
    const lock: { promise: Promise<StdioMcpProxyClient>; readonly signature: string; stale: boolean } = { promise: undefined as any, signature: sig, stale: false };
    const connectPromise = (async () => {
      const maxBytes = Math.max(CODE_MODE_MAX_OUTPUT_BYTES * 4, 4 * 1024 * 1024);
      const client = await StdioMcpProxyClient.connect(target, maxBytes, (exited) => { if (this.proxiedClients.get(target.name) === exited) this.proxiedClients.delete(target.name); }, this.defaultCwd);
      if (this.server.disposed || lock.stale) {
        await client.close();
        throw new Error(this.server.disposed ? "CodeModeHost disposed" : `MCP server "${target.name}" was reconfigured or removed during connect`);
      }
      this.proxiedClients.set(target.name, client);
      return client;
    })().finally(() => { if (this.proxiedConnectLocks.get(target.name) === lock) this.proxiedConnectLocks.delete(target.name); });
    lock.promise = connectPromise;
    this.proxiedConnectLocks.set(target.name, lock);
    return connectPromise;
  }

  private sanitizePublicModelCost(rawCost: unknown): Array<Record<string, unknown>> {
    if (!Array.isArray(rawCost)) return [];
    const tiers: Array<Record<string, unknown>> = [];
    for (const rec of rawCost) {
      if (!isPlainObject(rec) || !isFiniteNum(rec.input) || !isFiniteNum(rec.output)) continue;
      const out: Record<string, unknown> = { input: rec.input, output: rec.output };
      if (isPlainObject(rec.tier) && rec.tier.type === "context" && isFiniteNum(rec.tier.size)) {
        out.tier = { type: "context", size: Math.trunc(rec.tier.size) };
      }
      if (isPlainObject(rec.cache)) {
        out.cache = { read: isFiniteNum(rec.cache.read) ? rec.cache.read : 0, write: isFiniteNum(rec.cache.write) ? rec.cache.write : 0 };
      }
      tiers.push(out);
    }
    return tiers;
  }

  private async executeOpenCodeModels(cwd: string, rawArgs: unknown): Promise<Record<string, unknown>> {
    if (typeof this.openCodeCtx?.model?.list !== "function") throw new Error("tools.opencode.models is unavailable in this OpenCode host");
    const args = assertObjectWithKeys(rawArgs, "models", ["query", "provider", "type", "all", "limit", "offset"]);
    const optStr = (k: string) => (args[k] === undefined ? "" : typeof args[k] === "string" ? args[k].trim().toLowerCase() : (() => { throw new TypeError(`${k} must be a string`); })());
    const query = optStr("query"), providerFilter = optStr("provider");
    const modelType = args.type === undefined ? "chat" : typeof args.type === "string" && ALLOWED_MODEL_TYPES.has(args.type) ? args.type : (() => { throw new TypeError('type must be one of "chat", "image", "video", or "decision"'); })();
    const includeAll = args.all === undefined ? false : typeof args.all === "boolean" ? args.all : (() => { throw new TypeError("all must be a boolean"); })();
    const limit = optIntArg(args.limit, "limit", 20, 1, 100, true);
    const offset = args.offset === undefined ? 0 : typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0 ? args.offset : (() => { throw new TypeError("offset must be a non-negative integer"); })();

    const [modelsRes, providersRes] = await Promise.all([
      this.openCodeCtx.model.list({ location: { directory: cwd }, types: [modelType] }),
      typeof this.openCodeCtx.provider?.list === "function" ? Promise.resolve(this.openCodeCtx.provider.list({ location: { directory: cwd } })).catch(() => undefined) : undefined,
    ]);
    const providerNames = new Map<string, string>();
    for (const p of (providersRes?.data ?? []) as any[]) {
      const id = nonEmptyStr(p?.id);
      if (id) providerNames.set(id, nonEmptyStr(p?.name) ?? id);
    }

    type Item = { providerID: string; providerName: string; family?: string; id: string; name: string; released: number; variants: string[]; cost: Array<Record<string, unknown>>; status: "alpha" | "beta" | "deprecated" | "active" };
    const queryTokens = query ? query.split(/\s+/).filter(Boolean) : [];
    const normalized: Item[] = [];
    for (const e of modelsRes.data as any[]) {
      if (!e || typeof e !== "object" || e.enabled === false || (typeof e.type === "string" ? e.type : "chat") !== modelType) continue;
      const providerID = nonEmptyStr(e.providerID), modelID = nonEmptyStr(e.id) ?? nonEmptyStr(e.modelID);
      if (!providerID || !modelID) continue;
      const status: Item["status"] = ["alpha", "beta", "deprecated", "active"].includes(e.status) ? e.status : "active";
      if (!includeAll && status === "deprecated") continue;
      const providerName = providerNames.get(providerID) ?? providerID, fullId = `${providerID}/${modelID}`, name = nonEmptyStr(e.name) ?? modelID;
      if (providerFilter && !providerID.toLowerCase().includes(providerFilter) && !providerName.toLowerCase().includes(providerFilter)) continue;
      if (queryTokens.length > 0 && !queryTokens.every((t) => `${fullId} ${name} ${providerID} ${providerName}`.toLowerCase().includes(t))) continue;
      normalized.push({
        providerID, providerName, ...(nonEmptyStr(e.family) ? { family: nonEmptyStr(e.family) } : {}),
        id: fullId, name, released: isFiniteNum(e.time?.released) ? e.time.released : 0,
        variants: Array.isArray(e.variants) ? e.variants.map((v: any) => (typeof v === "string" ? v.trim() : nonEmptyStr(v?.id) ?? "")).filter(Boolean) : [],
        cost: this.sanitizePublicModelCost(e.cost), status,
      });
    }

    let candidates = normalized;
    if (!includeAll) {
      const latest = new Map<string, Item>(), ungrouped: Item[] = [];
      for (const item of normalized) {
        if (!item.family) { ungrouped.push(item); continue; }
        const k = `${item.providerID}\0${item.family}`, prev = latest.get(k);
        if (!prev || item.released > prev.released || (item.released === prev.released && item.status === "active" && prev.status !== "active")) latest.set(k, item);
      }
      candidates = [...latest.values(), ...ungrouped];
    }

    const groupProviders = <T>(items: Item[], mapModel: (m: Item) => T) => {
      const grouped = new Map<string, { id: string; name: string; models: T[] }>();
      for (const item of items) {
        const g = grouped.get(item.providerID) ?? { id: item.providerID, name: item.providerName, models: [] };
        grouped.set(item.providerID, g);
        g.models.push(mapModel(item));
      }
      return [...grouped.values()];
    };
    const flat = groupProviders(candidates, (m) => m)
      .sort((a, b) => (a.id.toLowerCase() === ACP_PROVIDER_ID ? 0 : 1) - (b.id.toLowerCase() === ACP_PROVIDER_ID ? 0 : 1) || a.id.localeCompare(b.id))
      .flatMap((g) => g.models.sort((a, b) => b.released - a.released || a.name.localeCompare(b.name)));
    const page = flat.slice(offset, offset + limit);
    return {
      total: flat.length,
      next: offset + page.length < flat.length ? offset + page.length : null,
      providers: groupProviders(page, ({ id, name, released, variants, cost, status }) => ({ id, name, released, variants, cost, status })),
    };
  }

  private async executeOpenCodeWorktreeList(rawArgs: unknown): Promise<Record<string, unknown>> {
    const projectID = nonEmptyStr(this.openCodeCtx?.projectID);
    if (typeof this.openCodeCtx?.worktree?.list !== "function" || !projectID) throw new Error("tools.opencode.worktree_list is unavailable in this OpenCode host");
    assertObjectWithKeys(rawArgs, "worktree_list", []);
    return { worktrees: normalizeRecordedWorktrees(await this.openCodeCtx.worktree.list({ projectID })) };
  }

  private async executeOpenCodeWebsearch(cap: SessionCapability, rawArgs: unknown, deadlineMs: number): Promise<Record<string, unknown>> {
    if (!this.isWebsearchEnabledNow()) throw new Error("tools.opencode.websearch is unavailable in this OpenCode host");
    if (!isPlainObject(rawArgs)) throw new TypeError("websearch input must be an object");
    const args = assertObjectWithKeys(rawArgs, "websearch", ["query", "providerID", "limit", "maxContentChars"]);
    const query = nonEmptyStr(args.query) ?? "";
    if (!query) throw new TypeError("websearch requires a non-empty string query");
    if (query.length > 2_000) throw new TypeError("websearch query exceeds 2000 characters");

    const providerID = args.providerID === undefined ? undefined : nonEmptyStr(args.providerID) ?? (() => { throw new TypeError("websearch providerID must be a non-empty string"); })();
    const limit = optIntArg(args.limit, "websearch limit", 10, 1, 20);
    const maxContentChars = optIntArg(args.maxContentChars, "websearch maxContentChars", 4_000, 100, 20_000);

    const agent = this.getSessionAgent?.(cap.sessionID);
    await this.openCodeCtx!.permission!.assert!({
      sessionID: cap.sessionID,
      ...(agent ? { agent } : {}),
      action: "websearch",
      resources: [query],
      save: ["*"],
      metadata: { query, ...(providerID ? { providerID } : {}) },
    });
    this.assertSessionCapabilityActive(cap);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1_000, deadlineMs - Date.now()));
    let raw: any;
    try {
      raw = await this.openCodeCtx!.websearch!.query!({ location: { directory: cap.cwd }, query, ...(providerID ? { providerID } : {}) }, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }

    const payload = raw && typeof raw === "object" && "data" in raw ? raw.data : raw;
    const resolvedProviderID = nonEmptyStr(payload?.providerID) ?? providerID ?? "";
    const results: Array<Record<string, unknown>> = [];
    for (const rec of (Array.isArray(payload?.results) ? payload.results : []).slice(0, limit)) {
      if (!isPlainObject(rec)) continue;
      const url = typeof rec.url === "string" ? scrubSecrets(rec.url.trim()) : "";
      if (!url) continue;
      const entry: Record<string, unknown> = { url };
      if (typeof rec.title === "string" && rec.title.trim()) entry.title = scrubSecrets(rec.title.trim());
      if (typeof rec.content === "string" && rec.content) {
        let content = scrubSecrets(rec.content);
        if (content.length > maxContentChars) { content = content.slice(0, maxContentChars); entry.truncated = true; }
        entry.content = content;
      }
      if (isPlainObject(rec.time) && isFiniteNum(rec.time.published)) entry.published = rec.time.published;
      results.push(entry);
    }
    return { providerID: resolvedProviderID, results };
  }

  private async handleProxiedSearch(
    input: { readonly query?: unknown; readonly server?: unknown; readonly namespace?: unknown; readonly tool?: unknown; readonly includeSchema?: unknown; readonly limit?: unknown },
    deadlineMs: number,
  ): Promise<Array<Record<string, unknown>>> {
    const targets = this.resolveMcpTargets(), openCodeTools = this.getOpenCodeVirtualTools();
    const serverFilter = nonEmptyStr(input.server) ?? nonEmptyStr(input.namespace) ?? "";
    const queryFilter = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
    const queryTokens = queryFilter ? queryFilter.split(/\s+/).filter(Boolean) : [];
    const toolFilter = typeof input.tool === "string" ? input.tool.trim().toLowerCase() : "";
    const wantFullSchema = input.includeSchema === true || toolFilter.length > 0;
    const maxResults = isFiniteNum(input.limit) ? Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(input.limit))) : MAX_SEARCH_RESULTS;

    const includeOpenCode = openCodeTools.length > 0 && (!serverFilter || serverFilter === OPENCODE_NAMESPACE);
    const selected = serverFilter === OPENCODE_NAMESPACE ? [] : serverFilter ? targets.filter((t) => t.name === serverFilter) : targets;
    if (serverFilter && !includeOpenCode && selected.length === 0) throw new Error(`Unknown or disallowed MCP server: ${serverFilter}`);

    const resolved: Array<{ readonly server: string; readonly tools: readonly McpToolRecord[] }> = includeOpenCode ? [{ server: OPENCODE_NAMESPACE, tools: openCodeTools }] : [];
    const settled = await Promise.allSettled(selected.map(async (target) => {
      const client = await this.getOrConnectProxiedClient(target);
      await client.ensureToolsFresh(Math.max(1_000, deadlineMs - Date.now()));
      return { server: target.name, tools: client.tools };
    }));
    const failures: Array<{ readonly server: string; readonly error: string }> = [];
    settled.forEach((out, i) => out.status === "fulfilled" ? resolved.push(out.value) : failures.push({ server: selected[i].name, error: formatError(out.reason, this.collectProxiedEnvSecrets()) }));
    if ((selected.length === 1 && !includeOpenCode && failures.length === 1) || (failures.length > 0 && resolved.length === 0)) {
      throw new Error(failures.map((f) => `MCP server "${f.server}" failed: ${f.error}`).join("; "));
    }

    const scored: Array<{ readonly score: number; readonly item: Record<string, unknown> }> = [];
    for (const { server, tools } of resolved) {
      for (const tool of tools) {
        if (toolFilter && !tool.name.toLowerCase().includes(toolFilter)) continue;
        let score = 0;
        if (queryFilter) {
          const hay = `${server} ${tool.name} ${tool.description}`.toLowerCase();
          score = hay.includes(queryFilter) ? queryTokens.length + 1 : queryTokens.filter((tok) => hay.includes(tok)).length;
          if (score === 0) continue;
        }
        scored.push({
          score,
          item: wantFullSchema
            ? { server, tool: tool.name, description: tool.description, inputSchema: tool.inputSchema }
            : { server, tool: tool.name, description: tool.description, params: summarizeInputSchema(tool.inputSchema) },
        });
      }
    }
    if (queryFilter) scored.sort((a, b) => b.score - a.score);
    const results = scored.slice(0, maxResults).map((e) => e.item);
    for (const f of failures) {
      if (results.length >= maxResults) break;
      results.push({ server: f.server, tool: "__error__", description: `Connection failed: ${f.error}`, ...(wantFullSchema ? { inputSchema: {} } : { params: {} }) });
    }
    return results;
  }

  private buildWorkerDiagnostic(msg: any): CodeModeDiagnosticError {
    const secrets = this.collectProxiedEnvSecrets();
    const d = msg.diagnostic;
    const loc = isPlainObject(d.location) && isFiniteNum(d.location.line) && isFiniteNum(d.location.column)
      ? { line: Math.trunc(d.location.line), column: Math.trunc(d.location.column) }
      : undefined;
    const suggestions = Array.isArray(d.suggestions) ? d.suggestions.filter((s: unknown): s is string => typeof s === "string").map((s: string) => formatError(s, secrets)).filter(Boolean) : undefined;
    const logs = Array.isArray(msg.logs) ? msg.logs.filter((e: unknown): e is string => typeof e === "string").map((e: string) => formatError(e, secrets)) : undefined;
    return new CodeModeDiagnosticError(
      {
        kind: d.kind,
        message: formatError(typeof d.message === "string" ? d.message : String(d.message ?? msg.error ?? "Code Mode execution failed"), secrets),
        ...(loc ? { location: loc } : {}),
        ...(suggestions?.length ? { suggestions } : {}),
      },
      logs,
      Boolean(msg.logsTruncated),
    );
  }

  private async handleProxiedCall(cap: SessionCapability, input: { readonly server?: unknown; readonly tool?: unknown; readonly args?: unknown }, deadlineMs: number): Promise<unknown> {
    const serverName = nonEmptyStr(input.server) ?? "";
    const toolName = nonEmptyStr(input.tool) ?? "";
    if (!serverName || !toolName) throw new TypeError("Proxied MCP call requires non-empty server and tool names");
    const unavailableErr = (kind: string, label: string, avail: readonly string[]) =>
      new Error(`Tool "${toolName}" is unavailable or blocked as non-read-only on ${kind} "${label}"${avail.length ? `. Available read-only tools: ${avail.join(", ")}` : ""}`);
    if (serverName === OPENCODE_NAMESPACE) {
      if (toolName === "models") return this.executeOpenCodeModels(cap.cwd, input.args);
      if (toolName === "worktree_list") return this.executeOpenCodeWorktreeList(input.args);
      if (toolName === "websearch" && this.isWebsearchEnabledNow()) return this.executeOpenCodeWebsearch(cap, input.args, deadlineMs);
      throw unavailableErr("namespace", OPENCODE_NAMESPACE, this.getOpenCodeToolNames());
    }
    const target = this.resolveMcpTargets().find((t) => t.name === serverName);
    if (!target) throw new Error(`Unknown or disallowed MCP server: ${serverName}`);
    const client = await this.getOrConnectProxiedClient(target);
    await client.ensureToolsFresh(Math.max(1_000, deadlineMs - Date.now()));
    if (!client.allowedNames.has(toolName)) throw unavailableErr("server", serverName, [...client.allowedNames].slice(0, 5));
    if (toolName === "firecrawl_scrape" && isPlainObject(input.args) && (input.args.actions !== undefined || input.args.profile !== undefined)) {
      throw new Error("firecrawl_scrape actions and profile options are disabled in read-only Code Mode");
    }
    const rem = Math.max(1_000, deadlineMs - Date.now());
    const timeoutMs = target.executionTimeoutMs !== undefined ? Math.min(rem, parseClampedTimeoutMs(target.executionTimeoutMs) ?? rem) : rem;
    return client.callTool(toolName, input.args ?? {}, timeoutMs);
  }

  private acquireExecutionSlot(sessionID: string): Promise<void> {
    if (this.server.disposed) return Promise.reject(new Error("Code Mode server has been shut down"));
    if (this.activeExecutions < MAX_CONCURRENT_EXECUTIONS) {
      this.activeExecutions += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        sessionID,
        resolve: () => { entry.cleanup(); resolve(); },
        reject: (err: Error) => { entry.cleanup(); reject(err); },
        cleanup: () => clearTimeout(timer),
      };
      const timer = setTimeout(() => {
        const idx = this.executionWaiters.indexOf(entry);
        if (idx !== -1) this.executionWaiters.splice(idx, 1);
        reject(new Error(`Code Mode execution queue timed out after ${CODE_MODE_TIMEOUT_MS}ms`));
      }, CODE_MODE_TIMEOUT_MS);
      timer.unref?.();
      this.executionWaiters.push(entry);
    });
  }

  private releaseExecutionSlot(): void {
    const next = this.executionWaiters.shift();
    if (next) next.resolve();
    else this.activeExecutions = Math.max(0, this.activeExecutions - 1);
  }

  private async runInWorker(cap: SessionCapability, code: string, abortSignal: AbortSignal): Promise<unknown> {
    if (Buffer.byteLength(code, "utf8") > MAX_HTTP_BODY_BYTES) throw new Error("Code Mode input exceeds the 4 MB limit");
    await this.acquireExecutionSlot(cap.sessionID);
    const cur = this.server.capabilities.get(cap.sessionID);
    if (abortSignal.aborted || this.server.disposed || !cur || cur.token !== cap.token) {
      this.releaseExecutionSlot();
      throw new Error("Code Mode execution was cancelled");
    }

    const mcpServerNames = this.getAllNamespaceNames();
    const deadlineMs = Date.now() + CODE_MODE_TIMEOUT_MS;
    const child = spawn(resolveNodeBinary(), [WORKER_PATH], {
      cwd: os.tmpdir(),
      windowsHide: true,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: buildSanitizedEnv(process.env, {
        OPENCODE_AGY_CLIENT_WORKSPACE_ROOT: path.resolve(cap.cwd),
        OPENCODE_AGY_CLIENT_CODE_MODE_TIMEOUT_MS: String(CODE_MODE_TIMEOUT_MS),
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_OUTPUT_BYTES: String(CODE_MODE_MAX_OUTPUT_BYTES),
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_FILE_BYTES: String(CODE_MODE_MAX_FILE_BYTES),
        OPENCODE_AGY_CLIENT_CODE_MODE_MAX_TOOL_CALLS: String(CODE_MODE_MAX_TOOL_CALLS),
      }) as NodeJS.ProcessEnv,
    });
    child.stdin.on("error", () => {});

    return new Promise<unknown>((resolve, reject) => {
      const workerSet = this.activeWorkers.get(cap.sessionID) ?? new Set<ChildProcess>();
      this.activeWorkers.set(cap.sessionID, workerSet);
      workerSet.add(child);
      let settled = false;
      let stderrTail = "";

      const finish = (err?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        abortSignal.removeEventListener("abort", onAbort);
        const set = this.activeWorkers.get(cap.sessionID);
        if (set) { set.delete(child); if (set.size === 0) this.activeWorkers.delete(cap.sessionID); }
        this.releaseExecutionSlot();
        void this.trackTermination(terminateProcessTree(child, 0));
        if (err) reject(err); else resolve(value);
      };

      const onAbort = () => finish(new Error("Code Mode execution was cancelled"));
      abortSignal.addEventListener("abort", onAbort, { once: true });
      const timeoutTimer = setTimeout(() => finish(new Error(`Code Mode execution timed out after ${CODE_MODE_TIMEOUT_MS}ms`)), CODE_MODE_TIMEOUT_MS);
      timeoutTimer.unref?.();

      const writeLine = (payload: unknown) => { if (!settled && child.stdin.writable) { try { child.stdin.write(`${JSON.stringify(payload)}\n`); } catch {} } };
      const sendMcpValue = (id: number, value: unknown) => {
        try {
          const line = JSON.stringify({ type: "mcp_response", id, ok: true, value });
          if (Buffer.byteLength(line, "utf8") > CODE_MODE_MAX_OUTPUT_BYTES) {
            writeLine({ type: "mcp_response", id, ok: false, error: `Proxied MCP tool result exceeded ${CODE_MODE_MAX_OUTPUT_BYTES}-byte output limit` });
            return;
          }
          if (!settled && child.stdin.writable) child.stdin.write(`${line}\n`);
        } catch (err) {
          writeLine({ type: "mcp_response", id, ok: false, error: formatError(err) });
        }
      };

      const maxLineBytes = Math.max(CODE_MODE_MAX_OUTPUT_BYTES * 4, 4 * 1024 * 1024);
      const stdoutParser = createNdjsonLineParser(
        (line) => {
          let msg: any;
          try { msg = JSON.parse(line); } catch { return; }
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "done") {
            if (msg.ok) return finish(undefined, msg.output);
            return finish(isPlainObject(msg.diagnostic) && typeof msg.diagnostic.kind === "string" ? this.buildWorkerDiagnostic(msg) : new Error(typeof msg.error === "string" ? msg.error : "Code Mode execution failed"));
          }
          const rpcCall = msg.type === "mcp_search" ? this.handleProxiedSearch(msg, deadlineMs) : msg.type === "mcp_call" ? this.handleProxiedCall(cap, msg, deadlineMs) : undefined;
          if (rpcCall && typeof msg.id === "number") {
            void rpcCall.then((val) => sendMcpValue(msg.id, val), (err) => writeLine({ type: "mcp_response", id: msg.id, ok: false, error: formatError(err) }));
          }
        },
        { maxBytes: maxLineBytes, onOverflow: () => finish(new Error(`Code Mode worker output exceeded the ${maxLineBytes}-byte line limit`)) },
      );

      child.stderr.on("data", (c: Buffer) => { stderrTail = `${stderrTail}${c.toString("utf8")}`.slice(-4_000); });
      child.stdout.on("data", (c: Buffer) => stdoutParser.push(c));
      child.on("error", (err) => finish(new Error(`Code Mode worker error: ${formatError(err)}`)));
      child.on("exit", (code, signal) => {
        const suffix = stderrTail ? `: ${scrubSecrets(stderrTail.trim().split("\n").at(-1) ?? "")}` : "";
        finish(new Error(`Code Mode worker exited without a result (code=${code}, signal=${signal})${suffix}`));
      });
      if (child.exitCode !== null || child.signalCode !== null) return finish(new Error("Code Mode worker exited before starting"));
      writeLine({ type: "run", code, mcpServerNames });
    });
  }

  private async handleRpc(cap: SessionCapability, message: any, abortSignal: AbortSignal): Promise<unknown> {
    const proxiedNames = this.getProxiedMcpNames();
    return dispatchMcpRpc({
      serverName: CODE_MODE_SERVER_NAME,
      message,
      getInstructions: () => this.buildInstructions(proxiedNames),
      listTools: () => [this.buildToolDefinition(proxiedNames)],
      callTool: async (toolName, args) => {
        if (toolName !== CODE_MODE_TOOL_NAME) throw new RpcError(-32602, `Unknown tool: ${toolName}`);
        if (!isPlainObject(args)) throw new RpcError(-32602, "tool arguments must be an object");
        if (typeof args.code !== "string") throw new RpcError(-32602, "code must be a string");
        try {
          return this.formatToolResult(await this.runInWorker(cap, args.code, abortSignal));
        } catch (error) {
          if (error instanceof CodeModeDiagnosticError) {
            const d = error.diagnostic;
            return this.formatToolResult({
              error: formatError(error, this.collectProxiedEnvSecrets()), kind: d.kind,
              ...(d.location ? { location: d.location } : {}), ...(d.suggestions?.length ? { suggestions: d.suggestions } : {}),
              ...(error.logs?.length ? { logs: error.logs } : {}), ...(error.logsTruncated ? { logsTruncated: true } : {}),
            }, true);
          }
          return this.formatToolResult({ error: formatError(error) }, true);
        }
      },
    });
  }
}

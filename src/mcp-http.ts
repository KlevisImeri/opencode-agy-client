import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AcpHttpMcpServer } from "./code-mode-config.js";

export const MCP_SERVER_VERSION = "0.7.1";

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export interface McpTextToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly isError?: boolean;
}

/** Builds a standard MCP text tool result payload. */
export function mcpTextResult(text: string, isError?: boolean): McpTextToolResult {
  return isError === undefined ? { content: [{ type: "text", text }] } : { content: [{ type: "text", text }], isError };
}

/** Normalizes a resolved path for case-insensitive comparison on Windows. */
export function normalizePathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isMissingPathError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT");
}

/**
 * Resolves a filesystem path through symlinks.
 *
 * @param value Path to canonicalize. Missing leaves are preserved below the nearest existing ancestor.
 * @returns The canonical path when it exists, otherwise the canonical existing ancestor rejoined with the missing leaves.
 */
export function canonicalizePath(value: string): string {
  const resolved = path.resolve(value);
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    if (!isMissingPathError(error)) return resolved;
  }
  const missingLeaves: string[] = [];
  let current = resolved;
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    missingLeaves.unshift(path.basename(current));
    current = parent;
    try {
      return path.join(fs.realpathSync.native(current), ...missingLeaves);
    } catch (error) {
      if (!isMissingPathError(error)) return resolved;
    }
  }
}

/** Reads MCP tool arguments, returning `undefined` when the payload is not a JSON object. */
export function readToolArguments(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

/** One validated MCP tool argument, or the message reported to the caller. */
export type ValidatedMcpInput<T> = { readonly value: T } | { readonly error: string };

export const MCP_MAX_STRING_ARG_CHARS = 512;

const MCP_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

/** Validates a trimmed, length-bounded, control-character-free string tool argument. */
export function validateMcpStringArg(raw: unknown, field: string): ValidatedMcpInput<string> {
  if (typeof raw !== "string") return { error: `Parameter "${field}" must be a string.` };
  const value = raw.trim();
  if (!value) return { error: `Parameter "${field}" must be a non-empty string.` };
  if (value.length > MCP_MAX_STRING_ARG_CHARS) {
    return { error: `Parameter "${field}" exceeds the ${MCP_MAX_STRING_ARG_CHARS}-character limit.` };
  }
  if (MCP_CONTROL_CHARS_RE.test(value)) return { error: `Parameter "${field}" contains control characters.` };
  return { value };
}

/** Rejects tool arguments outside a tool's declared schema keys. */
export function validateMcpArgumentKeys(
  args: Record<string, unknown>,
  allowed: readonly string[],
): ValidatedMcpInput<Record<string, unknown>> {
  const unknownKey = Object.keys(args).find((key) => !allowed.includes(key));
  if (unknownKey) {
    return {
      error: `Unknown argument "${unknownKey}". Accepted arguments: ${allowed.length > 0 ? allowed.join(", ") : "none"}.`,
    };
  }
  return { value: args };
}

/** Handles standard MCP initialization and lifecycle methods shared by HTTP MCP servers. */
export async function dispatchBaseMcpMethod(options: {
  readonly serverName: string;
  readonly version: string;
  readonly method: string;
  readonly params: any;
  readonly getInstructions: () => Promise<string> | string;
}): Promise<unknown | undefined> {
  const { serverName, version, method, params, getInstructions } = options;
  if (method === "shutdown" || method === "exit" || method === "ping") return {};
  if (method === "initialize") {
    return {
      protocolVersion: params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: serverName, version },
      instructions: await getInstructions(),
    };
  }
  return undefined;
}

/** Handles standard MCP lifecycle, `tools/list`, and `tools/call` JSON-RPC methods. */
export async function dispatchMcpRpc(options: {
  readonly serverName: string;
  readonly version?: string;
  readonly message: any;
  readonly getInstructions: () => Promise<string> | string;
  readonly listTools: () => Promise<ReadonlyArray<Record<string, unknown>>> | ReadonlyArray<Record<string, unknown>>;
  readonly callTool: (toolName: string, rawArgs: unknown) => Promise<unknown> | unknown;
}): Promise<unknown> {
  const method = String(options.message.method);
  const params = options.message.params ?? {};
  const base = await dispatchBaseMcpMethod({
    serverName: options.serverName,
    version: options.version ?? MCP_SERVER_VERSION,
    method,
    params,
    getInstructions: options.getInstructions,
  });
  if (base !== undefined) return base;
  if (method === "tools/list") {
    return { tools: await options.listTools() };
  }
  if (method === "tools/call") {
    const toolName = typeof params?.name === "string" ? params.name : "";
    return options.callTool(toolName, params?.arguments);
  }
  throw new RpcError(-32601, `Method not found: ${method}`);
}

export interface McpSessionCapability {
  readonly sessionID: string;
  readonly token: string;
  readonly tokenHash: Buffer;
}

export interface IssueCapabilityOptions<TCap extends McpSessionCapability> {
  readonly sessionID: string;
  readonly canReuse?: (existing: TCap) => boolean;
  readonly onBeforeRotate?: (existing: TCap) => Promise<void> | void;
  readonly tokenEncoding?: "hex" | "base64url";
  readonly create: (base: McpSessionCapability) => TCap;
}

/** Per-session capability registry shared by every isolated loopback MCP server. */
export interface McpCapabilityRegistry<TCap extends McpSessionCapability> {
  readonly disposed: boolean;
  readonly capabilities: ReadonlyMap<string, TCap>;
}

/**
 * Verifies a capability still owns its session slot on a live loopback MCP server.
 *
 * @param registry Server whose disposal state and capability map are checked.
 * @param capability Capability carried by the current tool invocation.
 * @param onDisposed Builds the error thrown after the server shut down.
 * @param onRevoked Builds the error thrown after the session capability rotated or was revoked.
 */
export function assertCapabilityActive<TCap extends McpSessionCapability>(
  registry: McpCapabilityRegistry<TCap>,
  capability: TCap,
  onDisposed: () => Error,
  onRevoked: () => Error,
): void {
  if (registry.disposed) throw onDisposed();
  const current = registry.capabilities.get(capability.sessionID);
  if (!current || current.token !== capability.token) throw onRevoked();
}

/** Revokes one session's capability on an isolated loopback MCP server. */
export function revokeSessionCapability<TCap extends McpSessionCapability>(
  server: { readonly capabilities: Map<string, TCap> },
  sessionID: string,
): void {
  server.capabilities.delete(sessionID);
}

interface LoopbackMcpHttpServerOptions<TCap extends McpSessionCapability> {
  readonly label: string;
  readonly maxBodyBytes?: number;
  readonly formatError: (error: unknown) => string;
  readonly onRpc: (cap: TCap, message: any, signal: AbortSignal) => Promise<unknown>;
}

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function extractHostHeaderHostname(host: string): string | undefined {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    if (endBracket <= 1) return undefined;
    const after = trimmed.slice(endBracket + 1);
    if (after && !/^:\d+$/.test(after)) return undefined;
    return trimmed.slice(1, endBracket);
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) return trimmed;
  if (trimmed.indexOf(":", colonIdx + 1) !== -1) return trimmed === "::1" ? "::1" : undefined;
  const port = trimmed.slice(colonIdx + 1);
  if (!/^\d+$/.test(port)) return undefined;
  return trimmed.slice(0, colonIdx);
}

/** Validates that an explicit Host header targets a loopback hostname regardless of port. Missing Host headers are rejected. */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined) return false;
  const hostname = extractHostHeaderHostname(host);
  return Boolean(hostname && ALLOWED_LOOPBACK_HOSTS.has(hostname));
}

/** Validates that an Origin header, if present, is an http/https loopback origin. */
export function isAllowedLoopbackOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === "") return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return ALLOWED_LOOPBACK_HOSTS.has(hostname);
}

/** Isolated loopback HTTP MCP transport serving `/mcp/:sessionID` with Bearer token authentication. */
export class LoopbackMcpHttpServer<TCap extends McpSessionCapability> {
  readonly capabilities = new Map<string, TCap>();
  private server?: http.Server;
  private boundPort = 0;
  private startPromise?: Promise<void>;
  private disposePromise?: Promise<void>;
  private isDisposed = false;
  private readonly maxBodyBytes: number;

  constructor(private readonly options: LoopbackMcpHttpServerOptions<TCap>) {
    this.maxBodyBytes = options.maxBodyBytes ?? 4 * 1024 * 1024;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  urlForSession(sessionID: string): string {
    if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    if (this.boundPort <= 0) throw new Error(`${this.options.label} HTTP server is not started`);
    return `http://127.0.0.1:${this.boundPort}/mcp/${encodeURIComponent(sessionID)}`;
  }

  /** Issues or reuses a per-session Bearer capability on this isolated loopback server. */
  async issueCapability(options: IssueCapabilityOptions<TCap>): Promise<TCap> {
    if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    const existing = this.capabilities.get(options.sessionID);
    if (existing && (options.canReuse ? options.canReuse(existing) : true)) {
      const reused = options.create({
        sessionID: options.sessionID,
        token: existing.token,
        tokenHash: existing.tokenHash,
      });
      this.capabilities.set(options.sessionID, reused);
      return reused;
    }
    if (existing && options.onBeforeRotate) {
      await options.onBeforeRotate(existing);
      if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    }
    const token = crypto.randomBytes(32).toString(options.tokenEncoding ?? "hex");
    const created = options.create({
      sessionID: options.sessionID,
      token,
      tokenHash: sha256(token),
    });
    this.capabilities.set(options.sessionID, created);
    return created;
  }

  /** Ensures this server is listening, issues/reuses the session capability, and returns its ACP HTTP MCP entry. */
  async issueSessionServer(
    options: IssueCapabilityOptions<TCap> & {
      readonly serverName: string;
      readonly returnUndefinedOnDisposed?: boolean;
    },
  ): Promise<AcpHttpMcpServer | undefined> {
    if (this.isDisposed) {
      if (options.returnUndefinedOnDisposed) return undefined;
      throw new Error(`${this.options.label} has been disposed`);
    }
    try {
      await this.ensureStarted();
    } catch (err) {
      if (options.returnUndefinedOnDisposed && this.isDisposed) return undefined;
      throw err;
    }
    if (this.isDisposed) {
      if (options.returnUndefinedOnDisposed) return undefined;
      throw new Error(`${this.options.label} has been disposed`);
    }
    let cap: TCap;
    try {
      cap = await this.issueCapability(options);
    } catch (err) {
      if (options.returnUndefinedOnDisposed && this.isDisposed) return undefined;
      throw err;
    }
    if (this.isDisposed) {
      if (options.returnUndefinedOnDisposed) return undefined;
      throw new Error(`${this.options.label} has been disposed`);
    }
    return {
      type: "http",
      name: options.serverName,
      url: this.urlForSession(options.sessionID),
      headers: [{ name: "Authorization", value: `Bearer ${cap.token}` }],
    };
  }

  async ensureStarted(): Promise<number> {
    if (this.isDisposed) throw new Error(`${this.options.label} has been disposed`);
    if (this.server && this.boundPort > 0) return this.boundPort;
    if (!this.startPromise) {
      const server = http.createServer((req, res) => void this.handleHttpRequest(req, res));
      this.server = server;
      this.startPromise = new Promise<void>((resolve, reject) => {
        const fail = (err: Error) => {
          server.off("error", fail);
          server.off("close", onClose);
          this.startPromise = undefined;
          if (this.server === server) this.server = undefined;
          reject(err);
        };
        const onClose = () => fail(new Error(`${this.options.label} HTTP server closed during startup`));
        server.once("error", fail);
        server.once("close", onClose);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", fail);
          server.off("close", onClose);
          const addr = server.address();
          this.startPromise = undefined;
          if (!addr || typeof addr === "string") {
            reject(new Error(`${this.options.label} failed to bind ephemeral loopback port`));
            return;
          }
          this.boundPort = addr.port;
          resolve();
        });
      });
    }
    await this.startPromise;
    if (this.isDisposed || !this.server || this.boundPort <= 0) {
      throw new Error(`${this.options.label} has been disposed`);
    }
    return this.boundPort;
  }

  dispose(): Promise<void> {
    this.isDisposed = true;
    this.capabilities.clear();
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = (async () => {
      if (this.startPromise) await this.startPromise.catch(() => {});
      const server = this.server;
      this.server = undefined;
      this.boundPort = 0;
      this.startPromise = undefined;
      if (!server) return;
      try {
        (server as any).closeIdleConnections?.();
        (server as any).closeAllConnections?.();
      } catch {}
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        timer.unref?.();
        try {
          server.close(() => {
            clearTimeout(timer);
            resolve();
          });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    })();
    return this.disposePromise;
  }

  private writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": String(body.byteLength),
    });
    res.end(body);
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const hostHeader = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
      if (!isLoopbackHostHeader(hostHeader)) return this.writeJson(res, 403, { error: "Forbidden host" });
      const originHeader = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
      if (!isAllowedLoopbackOrigin(originHeader)) return this.writeJson(res, 403, { error: "Forbidden origin" });

      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        return this.writeJson(res, 400, { error: "Invalid request URL" });
      }
      const match = /^\/mcp\/([^/]+)$/.exec(pathname);
      if (!match) return this.writeJson(res, 404, { error: "Not found" });

      let sessionID: string;
      try {
        sessionID = decodeURIComponent(match[1]);
      } catch {
        return this.writeJson(res, 400, { error: "Invalid session path" });
      }

      const cap = this.capabilities.get(sessionID);
      const auth = req.headers.authorization;
      const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!cap || !bearer || !crypto.timingSafeEqual(sha256(bearer), cap.tokenHash)) {
        return this.writeJson(res, 401, { error: "Unauthorized" });
      }
      if (req.method === "DELETE" || req.method === "GET") {
        return this.writeJson(res, req.method === "DELETE" ? 200 : 405, {});
      }
      if (req.method !== "POST") return this.writeJson(res, 405, { error: "Method not allowed" });

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let payloadTooLarge = false;
      try {
        for await (const chunk of req) {
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          totalBytes += buf.byteLength;
          if (totalBytes > this.maxBodyBytes) {
            payloadTooLarge = true;
            break;
          }
          chunks.push(buf);
        }
      } catch {
        return this.writeJson(res, 400, { error: "Request stream error" });
      }
      if (payloadTooLarge) return this.writeJson(res, 413, { error: "Payload too large" });

      let message: any;
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return this.writeJson(res, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
      }
      if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        return this.writeJson(res, 400, {
          jsonrpc: "2.0",
          id: message?.id ?? null,
          error: { code: -32600, message: "Invalid Request" },
        });
      }
      if (message.id === undefined || message.id === null) {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(202);
          res.end();
        }
        return;
      }

      const ac = new AbortController();
      const onClose = () => {
        if (!res.writableFinished) ac.abort();
      };
      res.on("close", onClose);
      try {
        const result = await this.options.onRpc(cap, message, ac.signal);
        this.writeJson(res, 200, { jsonrpc: "2.0", id: message.id, result });
      } catch (error) {
        const errPayload =
          error instanceof RpcError
            ? { code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) }
            : { code: -32603, message: this.options.formatError(error) };
        this.writeJson(res, 200, { jsonrpc: "2.0", id: message.id, error: errPayload });
      } finally {
        res.off("close", onClose);
      }
    } catch {
      this.writeJson(res, 500, { error: "Internal server error" });
    }
  }
}

/** Decodes newline-delimited JSON chunks while guarding against unbounded partial-line growth. */
export function createNdjsonLineParser(
  onLine: (line: string) => void,
  options?: { readonly maxBytes?: number; readonly onOverflow?: () => void },
): { push(chunk: Buffer): void } {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const maxBytes = options?.maxBytes;
  return {
    push(chunk: Buffer) {
      buffer += decoder.write(chunk);
      if (maxBytes !== undefined && buffer.length > maxBytes) {
        buffer = "";
        options?.onOverflow?.();
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) onLine(line);
      }
    },
  };
}

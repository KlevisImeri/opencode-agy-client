/**
 * Pure helpers behind the optional `./gui-experimental` OpenCode v2 GUI plugin entry.
 *
 * Kept free of Solid/DOM side effects so `tsc --noEmit` and `bun test` can cover
 * option parsing, RPC target resolution, reconnect keying, and ComposerPill formatting directly.
 */

import type { OpenCodeClient, RpcCallOptions } from "@opencode/client/promise";
import type {
  ComposerPillRow,
  ComposerPillTone,
  ComposerPillView,
  IconName,
  SettingEntry,
  UiSelectOption,
} from "@opencode/plugin/gui";
import {
  type AgyAuthMethodSetting,
  type AgyAvailableMcpServer,
  type AgyQuotaBridgePortInfo,
  type AgyQuotaBridgeTokenInfo,
  type AgyQuotaIndicatorSetting,
} from "./rpc.js";
import {
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  formatBadgeReset,
  formatCompactCooldown,
  formatQuotaBadge,
  formatSidebarAlert,
  parseBlockState,
  parseQuotaEntries,
  quotaLevel,
  resolveActiveBlockForBadge,
  type AgyBlockState,
  type QuotaBadgeLevel,
  type QuotaBadgeView,
  type QuotaEntryLike,
  type RpcEventStreamSource,
  type ServerConnectedSource,
} from "./tui-helpers.js";

export const GUI_PROVIDER_ID = "agy-client";

export interface AgyGuiOptions {
  readonly enabled: boolean;
  readonly commands: boolean;
  readonly quotaPill: boolean;
}

export type GuiServerDataLike = RpcEventStreamSource & ServerConnectedSource;

export interface GuiServerRefLike {
  readonly id?: string;
  readonly connected?: boolean;
  readonly client?: OpenCodeClient;
  readonly data?: GuiServerDataLike;
}

export interface GuiServersRegistryLike {
  get(id: string): GuiServerRefLike | undefined;
  list?(): readonly string[];
}

export interface GuiSessionLike {
  readonly id?: string;
  readonly directory?: string;
  readonly location?: { readonly directory?: string };
  readonly server?: GuiServerRefLike;
}

export interface GuiServerConnection {
  readonly serverId: string;
  readonly connected: true;
  readonly client: OpenCodeClient;
  readonly data?: GuiServerDataLike;
}

export interface GuiRpcTarget {
  readonly client: OpenCodeClient;
  readonly serverId: string;
  readonly sessionID?: string;
  readonly directory?: string;
  readonly options?: RpcCallOptions;
}

export interface GuiQuotaSnapshot {
  readonly serverId: string;
  readonly entries: readonly QuotaEntryLike[];
  readonly updatedAt: number;
}

export interface GuiComposerPillActions {
  readonly showStatus: () => void;
  readonly showVerboseStatus: () => void;
  readonly showQuota: () => void;
  readonly refreshSession: () => void;
  readonly checkForUpdates?: () => void;
}

export interface GuiComposerPillInput {
  readonly providerID?: string;
  readonly modelID?: string;
  readonly entries: readonly QuotaEntryLike[];
  readonly loading: boolean;
  readonly hasError: boolean;
  /** Icon for the healthy and idle capsule states; defaults to the app's `status` icon. */
  readonly idleIcon?: IconName;
  readonly block?: AgyBlockState;
  readonly alert?: string;
  readonly updateAvailable?: boolean;
  readonly nowMs?: number;
  readonly actions: GuiComposerPillActions;
}

export interface GuiStatusResponse {
  readonly summary: string;
  readonly markdown?: string;
  readonly block?: AgyBlockState;
}

export interface GuiQuotaResponse {
  readonly text: string;
  readonly entries: readonly QuotaEntryLike[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts summary, optional Markdown, and optional structured block state from an `AgyRpc.status` response. */
export function parseStatusResponse(raw: unknown): GuiStatusResponse {
  const record = isRecord(raw) ? raw : {};
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  const markdown = typeof record.markdown === "string" && record.markdown.trim() ? record.markdown : undefined;
  const block = parseBlockState(record.block);
  return {
    summary: summary || "No Antigravity status summary returned.",
    ...(markdown !== undefined ? { markdown } : {}),
    ...(block !== undefined ? { block } : {}),
  };
}

/** Extracts typed quota text and entries from an `AgyRpc.quota` response payload. */
export function parseQuotaResponse(raw: unknown): GuiQuotaResponse {
  const record = isRecord(raw) ? raw : {};
  const text = typeof record.text === "string" ? record.text : "";
  const entries = parseQuotaEntries(record.entries);
  return { text, entries };
}

/** Normalizes an optional `gui` options object into the flags the GUI entry acts on. */
export function resolveGuiOptions(rawOptions: unknown): AgyGuiOptions {
  const root = isRecord(rawOptions) ? rawOptions : {};
  const rawGui = root.gui;
  if (rawGui === false) {
    return { enabled: false, commands: false, quotaPill: false };
  }
  const gui = isRecord(rawGui) ? rawGui : {};
  const enabled = gui.enabled !== false;
  const commands = enabled && gui.commands !== false;
  const quotaPill = enabled && gui.quotaPill !== false;
  return { enabled, commands, quotaPill };
}

/** Resolves the workspace directory for a mounted GUI session, preferring live `location.directory`. */
export function resolveGuiSessionDirectory(session: GuiSessionLike | undefined): string | undefined {
  const candidates = [session?.location?.directory, session?.directory];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return undefined;
}

/**
 * Resolves the active, connected server handle for a mounted GUI session.
 * Returns `undefined` when no session is active or `server.connected !== true`,
 * gating RPC fetches, subscriptions, and refresh timers on a live connection.
 */
export function resolveGuiServerConnection(
  session: GuiSessionLike | undefined,
  servers: GuiServersRegistryLike | undefined,
  fallbackClient: OpenCodeClient,
): GuiServerConnection | undefined {
  if (!session) return undefined;
  const sessionServer = session.server;
  const rawId = typeof sessionServer?.id === "string" && sessionServer.id.trim() !== "" ? sessionServer.id.trim() : "";
  const liveServer = (rawId ? servers?.get(rawId) : undefined) ?? sessionServer;
  if (!liveServer || liveServer.connected !== true) return undefined;
  const serverId =
    typeof liveServer.id === "string" && liveServer.id.trim() !== "" ? liveServer.id.trim() : rawId || "default";
  const client = liveServer.client ?? sessionServer?.client ?? fallbackClient;
  const data = liveServer.data ?? sessionServer?.data;
  return {
    serverId,
    connected: true,
    client,
    ...(data ? { data } : {}),
  };
}

/** Equality comparator for reconnect-aware `createKeyed` server connections. */
export function isSameGuiServerConnection(
  previous: GuiServerConnection,
  next: GuiServerConnection,
): boolean {
  return (
    previous.serverId === next.serverId &&
    previous.connected === next.connected &&
    previous.client === next.client &&
    previous.data === next.data
  );
}

/** Combines multiple optional AbortSignals without leaking listeners. */
export function combineAbortSignals(...signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  const alreadyAborted = active.find((signal) => signal.aborted);
  if (alreadyAborted) return alreadyAborted;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return AbortSignal.any(active);
  }
  return active[0];
}

/**
 * Resolves the `OpenCodeClient` and `RpcCallOptions` for a GUI RPC invocation,
 * scoping to the routed session's server and directory when available.
 */
export function resolveGuiRpcTarget(
  session: GuiSessionLike | undefined,
  fallbackClient: OpenCodeClient,
  signal?: AbortSignal,
): GuiRpcTarget {
  const client = session?.server?.client ?? fallbackClient;
  const serverId =
    typeof session?.server?.id === "string" && session.server.id.trim() !== ""
      ? session.server.id.trim()
      : "default";
  const sessionID =
    typeof session?.id === "string" && session.id.trim() !== ""
      ? session.id.trim()
      : undefined;
  const directory = resolveGuiSessionDirectory(session);
  const options: RpcCallOptions | undefined =
    directory || signal
      ? {
          ...(directory ? { location: { directory } } : {}),
          ...(signal ? { signal } : {}),
        }
      : undefined;
  return {
    client,
    serverId,
    ...(sessionID ? { sessionID } : {}),
    ...(directory ? { directory } : {}),
    ...(options ? { options } : {}),
  };
}

const KEY_SEP = "\u0000";

/**
 * Encodes a stable primitive key for `createLatest` so identical server/directory/tick
 * reads do not restart in-flight quota requests.
 */
export function buildQuotaRequestKey(
  providerID: string | undefined,
  serverId: string | undefined,
  directory: string | undefined,
  refreshTick: number,
): string | undefined {
  if (providerID !== GUI_PROVIDER_ID) return undefined;
  const server = typeof serverId === "string" && serverId.trim() !== "" ? serverId.trim() : "default";
  const dir = typeof directory === "string" ? directory.trim() : "";
  return `${server}${KEY_SEP}${dir}${KEY_SEP}${refreshTick}`;
}

/** Decodes a key produced by `buildQuotaRequestKey`. */
export function parseQuotaRequestKey(key: string): {
  readonly serverId: string;
  readonly directory?: string;
  readonly refreshTick: number;
} {
  const [serverId = "default", rawDir = "", rawTick = "0"] = key.split(KEY_SEP);
  const directory = rawDir.trim() || undefined;
  const parsedTick = Number(rawTick);
  return {
    serverId: serverId || "default",
    ...(directory ? { directory } : {}),
    refreshTick: Number.isFinite(parsedTick) ? parsedTick : 0,
  };
}

/** Picks the freshest quota snapshot matching `serverId`. */
export function selectServerQuotaEntries(
  serverId: string,
  fetched: GuiQuotaSnapshot | undefined,
  manual: GuiQuotaSnapshot | undefined,
  ...extra: ReadonlyArray<GuiQuotaSnapshot | undefined>
): readonly QuotaEntryLike[] {
  const candidates = [fetched, manual, ...extra].filter(
    (snapshot): snapshot is GuiQuotaSnapshot => snapshot !== undefined && snapshot.serverId === serverId,
  );
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates[0].entries;
}

/** Maps a TUI/shared quota severity level to a GUI `ComposerPillTone`. */
export function quotaLevelToPillTone(level: QuotaBadgeLevel): ComposerPillTone {
  if (level === "low") return "danger";
  if (level === "warn") return "warning";
  return "success";
}

function quotaLevelToPillIcon(level: QuotaBadgeLevel): IconName {
  if (level === "low") return "circle-exclamation";
  if (level === "warn") return "warning";
  return "status";
}

/** Formats a compact capsule label from `formatQuotaBadge` output (e.g. `AGY 85% · 2h15m`). */
export function formatGuiPillLabel(badge: QuotaBadgeView): string {
  return `${badge.prefix.trim()}${badge.pctText}${badge.resetText}`;
}

/** Formats a concise detail string for the pill's Show quota menu row (e.g. `85% · 2h15m`). */
export function formatGuiQuotaRowDetail(badge: QuotaBadgeView): string {
  return `${badge.pctText.trim()}${badge.resetText}`;
}

/**
 * Builds the `ComposerPillView` shown above the composer when an `agy-client/*` model
 * is selected, or `undefined` when another provider is active.
 *
 * Active cooldown/ToS alerts always take priority over stale cached quota on the capsule
 * and appear as a read-only alert row alongside read-only per-bucket quota rows in the menu.
 */
export function buildComposerPillView(input: GuiComposerPillInput): ComposerPillView | undefined {
  if (input.providerID !== GUI_PROVIDER_ID) return undefined;

  const nowMs = input.nowMs ?? Date.now();
  const alertInput = { block: input.block, alert: input.alert };
  const activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  const sidebarAlert = formatSidebarAlert(input.alert, input.block, nowMs);
  const quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs, alertInput);
  const idleIcon: IconName = input.idleIcon ?? "status";

  let label: string;
  let icon: IconName;
  let tone: ComposerPillTone | undefined;
  let quotaDetail: string | undefined;

  if (quotaBadge) {
    label = formatGuiPillLabel(quotaBadge);
    icon = quotaBadge.level === "ok" ? idleIcon : quotaLevelToPillIcon(quotaBadge.level);
    tone = quotaLevelToPillTone(quotaBadge.level);
    quotaDetail = formatGuiQuotaRowDetail(quotaBadge);
  } else if (sidebarAlert || input.hasError) {
    label = "AGY";
    icon = "warning";
    tone = "warning";
    quotaDetail = "unavailable";
  } else if (input.loading) {
    label = "AGY …";
    icon = idleIcon;
    tone = undefined;
    quotaDetail = "loading…";
  } else {
    label = "AGY";
    icon = idleIcon;
    tone = undefined;
    quotaDetail = undefined;
  }

  const rows: ComposerPillRow[] = [];

  if (sidebarAlert) {
    const alertTone: ComposerPillTone = sidebarAlert.level === "low" ? "danger" : "warning";
    const alertIcon: IconName = sidebarAlert.level === "low" ? "circle-exclamation" : "warning";
    const alertDetail =
      activeBlock?.kind === "tos_disabled"
        ? "ToS"
        : activeBlock?.kind === "cooldown"
          ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}`
          : undefined;
    rows.push({
      id: "alert",
      label: sidebarAlert.text,
      icon: alertIcon,
      tone: alertTone,
      ...(alertDetail ? { detail: alertDetail } : {}),
    });
  }

  if (Array.isArray(input.entries)) {
    for (let i = 0; i < input.entries.length; i += 1) {
      const entry = input.entries[i];
      if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining)) {
        continue;
      }
      const pct = Math.round(Math.min(100, Math.max(0, entry.percentRemaining)));
      const level = quotaLevel(pct);
      const bucketLabel = (entry.label || entry.name || "Quota").trim() || "Quota";
      rows.push({
        id: `bucket-${i}`,
        label: bucketLabel,
        icon: quotaLevelToPillIcon(level),
        tone: quotaLevelToPillTone(level),
        detail: `${pct}%${formatBadgeReset(entry, pct, nowMs)}`,
      });
    }
  }

  rows.push(
    {
      id: "status",
      label: "Show status",
      icon: "info",
      run: input.actions.showStatus,
    },
    {
      id: "status-verbose",
      label: "Show verbose status",
      icon: "code-lines",
      run: input.actions.showVerboseStatus,
    },
    {
      id: "quota",
      label: "Show quota",
      icon: "speed-test",
      ...(quotaDetail ? { detail: quotaDetail } : {}),
      ...(tone ? { tone } : {}),
      run: input.actions.showQuota,
    },
    {
      id: "refresh",
      label: "Refresh ACP session",
      icon: "refresh",
      run: input.actions.refreshSession,
    },
  );

  if (input.actions.checkForUpdates) {
    rows.push(
      input.updateAvailable
        ? {
            id: "update",
            label: "Update available",
            detail: "Install",
            icon: "download",
            tone: "success",
            run: input.actions.checkForUpdates,
          }
        : {
            id: "update",
            label: "Check for updates",
            icon: "download",
            run: input.actions.checkForUpdates,
          },
    );
  }

  return {
    label,
    icon,
    ...(tone ? { tone } : {}),
    title: "Antigravity",
    rows,
  };
}

export const AGY_SETTINGS_PAGE_ID = "antigravity" as const;

export type TuiQuotaIndicatorSelectValue = "auto" | "true" | "false";
export type McpServerAccessMode = "default" | "allow" | "deny";

export const TUI_QUOTA_INDICATOR_SELECT_OPTIONS: readonly UiSelectOption<TuiQuotaIndicatorSelectValue>[] = [
  { value: "auto", label: "Auto (hide when opencode-quota is active)" },
  { value: "true", label: "Always show" },
  { value: "false", label: "Hidden" },
];

export const AUTH_METHOD_SELECT_OPTIONS: readonly UiSelectOption<AgyAuthMethodSetting>[] = [
  { value: "", label: "Default (auto)" },
  { value: "oauth-personal", label: "OAuth Personal (oauth-personal)" },
  { value: "oauth-business", label: "OAuth Business (oauth-business)" },
  { value: "gemini-api-key", label: "Gemini API Key (gemini-api-key)" },
  { value: "agent-platform", label: "Agent Platform (agent-platform)" },
];

export const MCP_ACCESS_SELECT_OPTIONS: readonly UiSelectOption<McpServerAccessMode>[] = [
  { value: "default", label: "Default" },
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" },
];

export const AGY_SETTINGS_SEARCH_ENTRIES: readonly SettingEntry[] = [
  {
    id: AGY_SETTINGS_PAGE_ID,
    title: "Antigravity",
    description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings",
    keywords: "antigravity agy acp plugin settings",
  },
  {
    id: "agy-gui-quota-pill",
    title: "Desktop quota pill",
    description: "Show the Antigravity quota and status pill above the composer in OpenCode Desktop",
    keywords: "antigravity agy gui desktop quota pill composer badge",
  },
  {
    id: "agy-gui-commands",
    title: "Desktop command palette actions",
    description: "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette",
    keywords: "antigravity agy gui desktop commands palette",
  },
  {
    id: "agy-tui-quota-indicator",
    title: "TUI quota badge",
    description: "Control the Antigravity quota badge in the TUI prompt footer",
    keywords: "antigravity agy tui quota indicator footer badge auto",
  },
  {
    id: "agy-tui-sidebar",
    title: "TUI sidebar quota panel",
    description: "Show Antigravity quota groups and alerts in the TUI sidebar",
    keywords: "antigravity agy tui sidebar quota panel",
  },
  {
    id: "agy-tui-commands",
    title: "TUI command palette actions",
    description: "Register Antigravity commands in the TUI command palette",
    keywords: "antigravity agy tui commands palette",
  },
  {
    id: "agy-updates-auto-check",
    title: "Automatic update checks",
    description: "Check for opencode-agy-client npm package updates every 24 hours",
    keywords: "antigravity agy updates auto check 24h npm",
  },
  {
    id: "agy-updates-check-now",
    title: "Check for updates",
    description: "Check npm for a newer opencode-agy-client release and install if available",
    keywords: "antigravity agy update upgrade version check now",
  },
  {
    id: "agy-bridge-code-mode",
    title: "Code Mode bridge",
    description: "Expose the read-only Code Mode MCP server to Antigravity sessions",
    keywords: "antigravity agy bridge codemode code mode mcp",
  },
  {
    id: "agy-bridge-skills",
    title: "Skills bridge",
    description: "Expose the read-only opencode-skill MCP server for OpenCode skills",
    keywords: "antigravity agy bridge skills opencode-skill mcp",
  },
  {
    id: "agy-bridge-worktrees",
    title: "Worktrees bridge",
    description: "Expose the opencode-worktree MCP server for git worktree management",
    keywords: "antigravity agy bridge worktrees git opencode-worktree mcp",
  },
  {
    id: "agy-bridge-auth-method",
    title: "Fallback authentication method",
    description: "Authentication method passed to agy acp when no explicit account login is configured",
    keywords: "antigravity agy auth authentication oauth gemini-api-key agent-platform",
  },
  {
    id: "agy-codemode-mcp",
    title: "Code Mode MCP access",
    description: "Choose which read-only OpenCode MCP servers are allowed or denied in Code Mode",
    keywords: "antigravity agy codemode mcpAllow mcpDeny allowlist denylist mcp servers",
  },
  {
    id: "agy-mcp-forward-enabled",
    title: "Enable MCP forwarding",
    description: "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions",
    keywords: "antigravity agy mcpForward mcp forwarding allow deny acp",
  },
  {
    id: "agy-quota-bridge-enabled",
    title: "Enable local quota bridge",
    description: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota",
    keywords: "antigravity agy quotaBridge quota bridge http opencode-quota",
  },
  {
    id: "agy-quota-bridge-token",
    title: "Quota bridge access token",
    description: "Manage the optional fixed access token for the local quota bridge",
    keywords: "antigravity agy quotaBridge token secret bearer auth",
  },
  {
    id: "agy-quota-bridge-port",
    title: "Quota bridge port",
    description: "Use a fixed localhost port (1 to 65535) for the local quota bridge, or an automatic localhost port",
    keywords: "antigravity agy quotaBridge port localhost http fixed auto",
  },
  {
    id: "agy-settings-reset",
    title: "Reset Antigravity settings",
    description: "Clear saved settings and revert to defaults",
    keywords: "antigravity agy reset defaults saved clear",
  },
];

export function quotaIndicatorToSelectValue(value: AgyQuotaIndicatorSetting): TuiQuotaIndicatorSelectValue {
  if (value === true) return "true";
  if (value === false) return "false";
  return "auto";
}

export function selectValueToQuotaIndicator(value: string): AgyQuotaIndicatorSetting {
  if (value === "true") return true;
  if (value === "false") return false;
  return "auto";
}

function dedupeStrings(raw: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Resolves a connected server handle for settings sync and `settings_changed` subscriptions,
 * preferring the active session's server and falling back to the desktop sidecar or first
 * connected server so Settings works even on Home or with a non-Antigravity model.
 */
export function resolveGuiSettingsServerConnection(
  session: GuiSessionLike | undefined,
  servers: GuiServersRegistryLike | undefined,
  fallbackClient: OpenCodeClient,
): GuiServerConnection | undefined {
  const fromSession = resolveGuiServerConnection(session, servers, fallbackClient);
  if (fromSession) return fromSession;

  const sidecar = servers?.get("sidecar");
  if (sidecar && sidecar.connected === true) {
    return {
      serverId: typeof sidecar.id === "string" && sidecar.id.trim() ? sidecar.id.trim() : "sidecar",
      connected: true,
      client: sidecar.client ?? fallbackClient,
      ...(sidecar.data ? { data: sidecar.data } : {}),
    };
  }

  const ids = typeof servers?.list === "function" ? servers.list() : [];
  for (const id of ids) {
    const candidate = servers?.get(id);
    if (!candidate || candidate.connected !== true) continue;
    return {
      serverId: typeof candidate.id === "string" && candidate.id.trim() ? candidate.id.trim() : id,
      connected: true,
      client: candidate.client ?? fallbackClient,
      ...(candidate.data ? { data: candidate.data } : {}),
    };
  }

  return undefined;
}

export interface GuiMcpServerRowModel {
  readonly name: string;
  readonly mode: McpServerAccessMode;
  readonly available: boolean;
  readonly eligible: boolean;
  readonly description: string;
}

function describeAvailableMcpServer(server: AgyAvailableMcpServer, scope: "codeMode" | "mcpForward"): string {
  const parts: string[] = [server.type, server.status];
  if (server.disabled === true) {
    parts.push("disabled in config");
  }
  if (scope === "codeMode") {
    if (server.codemode === false) {
      parts.push("disabled by codemode: false");
    } else if (!server.codeModeEligible) {
      parts.push("requires a local stdio server");
    }
  } else if (!server.forwardEligible) {
    parts.push("not available for forwarding");
  }
  return parts.join(" · ");
}

/**
 * Builds the combined list of MCP server rows for Code Mode or ACP MCP forwarding:
 * all discovered OpenCode MCP servers plus any configured allow/deny names not
 * currently present in `availableServers` so stale entries can be removed.
 */
export function buildMcpServerRows(
  availableServers: readonly AgyAvailableMcpServer[],
  allow: readonly string[],
  deny: readonly string[],
  scope: "codeMode" | "mcpForward",
): GuiMcpServerRowModel[] {
  const allowSet = new Set(allow);
  const denySet = new Set(deny);
  const seen = new Set<string>();
  const rows: GuiMcpServerRowModel[] = [];

  for (const server of availableServers) {
    const name = server.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const mode: McpServerAccessMode = denySet.has(name) ? "deny" : allowSet.has(name) ? "allow" : "default";
    const eligible = scope === "codeMode" ? server.codeModeEligible : server.forwardEligible;
    rows.push({
      name,
      mode,
      available: true,
      eligible,
      description: describeAvailableMcpServer(server, scope),
    });
  }

  const extraNames = [...new Set([...allow, ...deny])].filter((name) => name.trim() !== "" && !seen.has(name.trim()));
  for (const rawName of extraNames) {
    const name = rawName.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const mode: McpServerAccessMode = denySet.has(name) ? "deny" : "allow";
    rows.push({
      name,
      mode,
      available: false,
      eligible: false,
      description: `Configured in ${mode} list (not currently in OpenCode MCP config)`,
    });
  }

  return rows;
}

/** Computes updated deduplicated `allow` and `deny` arrays after changing one server's mode. */
export function applyMcpServerMode(
  allow: readonly string[],
  deny: readonly string[],
  serverName: string,
  mode: McpServerAccessMode,
): { readonly allow: string[]; readonly deny: string[] } {
  const target = serverName.trim();
  const nextAllow = dedupeStrings(allow).filter((name) => name !== target);
  const nextDeny = dedupeStrings(deny).filter((name) => name !== target);
  if (target) {
    if (mode === "allow") nextAllow.push(target);
    if (mode === "deny") nextDeny.push(target);
  }
  return { allow: nextAllow, deny: nextDeny };
}

/** Formats the masked token status description without ever exposing a raw secret. */
export function formatQuotaBridgeTokenDescription(tokenInfo: AgyQuotaBridgeTokenInfo): string {
  const maskedText = tokenInfo.masked ? ` (${tokenInfo.masked})` : "";
  if (tokenInfo.readOnly) {
    return `Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_TOKEN${maskedText}. Read-only; unset the environment variable to manage the token here.`;
  }
  if (tokenInfo.configured && tokenInfo.source === "storage") {
    return `Saved token${maskedText}. Enter a new token (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters) to replace it, or clear it below.`;
  }
  return `No fixed token set (using a temporary per-session token). Enter at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters to set one.`;
}

/** Formats Quota Bridge port metadata for Desktop Settings. `0` means an automatic localhost port. */
export function formatQuotaBridgePortDescription(portInfo: AgyQuotaBridgePortInfo): string {
  const shownPort = portInfo.port > 0 ? String(portInfo.port) : "Auto (OS-assigned)";
  if (portInfo.readOnly) {
    return `Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_PORT (${shownPort}). Read-only; unset the environment variable to manage the port here.`;
  }
  if (portInfo.source === "storage") {
    return `Fixed localhost port ${shownPort}. Enter a new port from 1 to 65535, or 0 to use Auto.`;
  }
  return "Automatic localhost port. Enter a number from 1 to 65535 to set a fixed port, or 0 for Auto.";
}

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
  AGY_RPC_EVENT_TYPES,
  type AgyAuthMethodSetting,
  type AgyAvailableMcpServer,
  type AgyAvailableMcpServerStatus,
  type AgyAvailableMcpServerType,
  type AgyEffectiveSettings,
  type AgyQuotaBridgeTokenInfo,
  type AgyQuotaBridgeTokenSource,
  type AgyQuotaIndicatorSetting,
  type AgySettingsChangedEvent,
  type AgySettingsOverrides,
  type AgySettingsSnapshot,
} from "./rpc.js";
import {
  formatBadgeReset,
  formatCompactCooldown,
  formatQuotaBadge,
  formatRpcError,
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

/** Normalizes optional `gui` settings from `opencode.json` plugin options. */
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
  const activeBlock = resolveActiveBlockForBadge(
    { block: input.block, alert: input.alert },
    nowMs,
  );
  const sidebarAlert = formatSidebarAlert(input.alert, input.block, nowMs);
  const quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs);

  let label: string;
  let icon: IconName;
  let tone: ComposerPillTone | undefined;
  let quotaDetail: string | undefined;

  if (activeBlock?.kind === "tos_disabled") {
    label = "AGY disabled";
    icon = "circle-exclamation";
    tone = "danger";
    quotaDetail = "disabled";
  } else if (activeBlock?.kind === "cooldown") {
    const cooldownSuffix = formatCompactCooldown(activeBlock.untilMs, nowMs);
    label = `AGY paused${cooldownSuffix}`;
    icon = "warning";
    tone = "warning";
    quotaDetail = `paused${cooldownSuffix}`;
  } else if (quotaBadge) {
    label = formatGuiPillLabel(quotaBadge);
    icon = quotaLevelToPillIcon(quotaBadge.level);
    tone = quotaLevelToPillTone(quotaBadge.level);
    quotaDetail = formatGuiQuotaRowDetail(quotaBadge);
  } else if (sidebarAlert || input.hasError) {
    label = "AGY";
    icon = "warning";
    tone = "warning";
    quotaDetail = "unavailable";
  } else if (input.loading) {
    label = "AGY …";
    icon = "status";
    tone = undefined;
    quotaDetail = "loading…";
  } else {
    label = "AGY";
    icon = "status";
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
export const QUOTA_BRIDGE_TOKEN_MIN_LENGTH = 32;

export type TuiQuotaIndicatorSelectValue = "auto" | "true" | "false";
export type McpServerAccessMode = "default" | "allow" | "deny";

export const TUI_QUOTA_INDICATOR_SELECT_OPTIONS: readonly UiSelectOption<TuiQuotaIndicatorSelectValue>[] = [
  { value: "auto", label: "Auto (yield to opencode-quota)" },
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
    description: "Configure Antigravity (agy acp) UI surfaces, bridges, MCP allowlists, and quota bridge settings",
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
    description: "Show Antigravity quota buckets and alerts in the TUI sidebar",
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
    description: "Serve structured Antigravity quota over a loopback HTTP bridge for external consumers",
    keywords: "antigravity agy quotaBridge quota bridge http opencode-quota",
  },
  {
    id: "agy-quota-bridge-token",
    title: "Quota bridge Bearer token",
    description: "Manage the optional static Bearer token for the local quota bridge",
    keywords: "antigravity agy quotaBridge token secret bearer auth",
  },
  {
    id: "agy-settings-reset",
    title: "Reset Antigravity settings",
    description: "Clear saved Antigravity setting overrides and revert to opencode.jsonc and defaults",
    keywords: "antigravity agy reset defaults overrides clear",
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

const VALID_AUTH_METHODS = new Set<AgyAuthMethodSetting>([
  "",
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]);

const VALID_TOKEN_SOURCES = new Set<AgyQuotaBridgeTokenSource>(["env", "storage", "config", "none"]);
const VALID_MCP_TYPES = new Set<AgyAvailableMcpServerType>(["local", "remote", "unknown"]);
const VALID_MCP_STATUSES = new Set<AgyAvailableMcpServerStatus>([
  "connected",
  "pending",
  "disabled",
  "failed",
  "needs_auth",
  "unknown",
]);

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseQuotaIndicator(raw: unknown): AgyQuotaIndicatorSetting {
  if (raw === true || raw === false || raw === "auto") return raw;
  return "auto";
}

function parseAuthMethod(raw: unknown): AgyAuthMethodSetting {
  if (typeof raw === "string" && VALID_AUTH_METHODS.has(raw as AgyAuthMethodSetting)) {
    return raw as AgyAuthMethodSetting;
  }
  return "";
}

function parseEffectiveSettings(raw: unknown): AgyEffectiveSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const tui = isRecord(raw.tui) ? raw.tui : undefined;
  const gui = isRecord(raw.gui) ? raw.gui : undefined;
  const updates = isRecord(raw.updates) ? raw.updates : undefined;
  const codeMode = isRecord(raw.codeMode) ? raw.codeMode : undefined;
  const quotaBridge = isRecord(raw.quotaBridge) ? raw.quotaBridge : undefined;
  const mcpForward = isRecord(raw.mcpForward) ? raw.mcpForward : undefined;
  if (!tui || !gui || !updates || !codeMode || !quotaBridge || !mcpForward) return undefined;
  return {
    tui: {
      quotaIndicator: parseQuotaIndicator(tui.quotaIndicator),
      sidebar: tui.sidebar !== false,
      commands: tui.commands !== false,
    },
    gui: {
      quotaPill: gui.quotaPill !== false,
      commands: gui.commands !== false,
    },
    updates: {
      autoCheck: updates.autoCheck !== false,
    },
    codeMode: {
      enabled: codeMode.enabled !== false,
      mcpAllow: parseStringArray(codeMode.mcpAllow),
      mcpDeny: parseStringArray(codeMode.mcpDeny),
    },
    skills: raw.skills !== false,
    worktrees: raw.worktrees !== false,
    quotaBridge: {
      enabled: quotaBridge.enabled !== false,
    },
    authMethod: parseAuthMethod(raw.authMethod),
    mcpForward: {
      enabled: mcpForward.enabled === true,
      allow: parseStringArray(mcpForward.allow),
      deny: parseStringArray(mcpForward.deny),
    },
  };
}

function parseSettingsOverrides(raw: unknown): AgySettingsOverrides {
  if (!isRecord(raw)) return {};
  const out: Record<string, unknown> = {};
  if (isRecord(raw.tui)) {
    const tui: Record<string, unknown> = {};
    if (raw.tui.quotaIndicator !== undefined) tui.quotaIndicator = parseQuotaIndicator(raw.tui.quotaIndicator);
    if (typeof raw.tui.sidebar === "boolean") tui.sidebar = raw.tui.sidebar;
    if (typeof raw.tui.commands === "boolean") tui.commands = raw.tui.commands;
    if (Object.keys(tui).length > 0) out.tui = tui;
  }
  if (isRecord(raw.gui)) {
    const gui: Record<string, unknown> = {};
    if (typeof raw.gui.quotaPill === "boolean") gui.quotaPill = raw.gui.quotaPill;
    if (typeof raw.gui.commands === "boolean") gui.commands = raw.gui.commands;
    if (Object.keys(gui).length > 0) out.gui = gui;
  }
  if (isRecord(raw.updates) && typeof raw.updates.autoCheck === "boolean") {
    out.updates = { autoCheck: raw.updates.autoCheck };
  }
  if (isRecord(raw.codeMode)) {
    const codeMode: Record<string, unknown> = {};
    if (typeof raw.codeMode.enabled === "boolean") codeMode.enabled = raw.codeMode.enabled;
    if (Array.isArray(raw.codeMode.mcpAllow)) codeMode.mcpAllow = parseStringArray(raw.codeMode.mcpAllow);
    if (Array.isArray(raw.codeMode.mcpDeny)) codeMode.mcpDeny = parseStringArray(raw.codeMode.mcpDeny);
    if (Object.keys(codeMode).length > 0) out.codeMode = codeMode;
  }
  if (typeof raw.skills === "boolean") out.skills = raw.skills;
  if (typeof raw.worktrees === "boolean") out.worktrees = raw.worktrees;
  if (isRecord(raw.quotaBridge)) {
    const quotaBridge: Record<string, unknown> = {};
    if (typeof raw.quotaBridge.enabled === "boolean") quotaBridge.enabled = raw.quotaBridge.enabled;
    if (typeof raw.quotaBridge.hasTokenOverride === "boolean") {
      quotaBridge.hasTokenOverride = raw.quotaBridge.hasTokenOverride;
    }
    if (Object.keys(quotaBridge).length > 0) out.quotaBridge = quotaBridge;
  }
  if (typeof raw.authMethod === "string" && VALID_AUTH_METHODS.has(raw.authMethod as AgyAuthMethodSetting)) {
    out.authMethod = raw.authMethod;
  }
  if (isRecord(raw.mcpForward)) {
    const mcpForward: Record<string, unknown> = {};
    if (typeof raw.mcpForward.enabled === "boolean") mcpForward.enabled = raw.mcpForward.enabled;
    if (Array.isArray(raw.mcpForward.allow)) mcpForward.allow = parseStringArray(raw.mcpForward.allow);
    if (Array.isArray(raw.mcpForward.deny)) mcpForward.deny = parseStringArray(raw.mcpForward.deny);
    if (Object.keys(mcpForward).length > 0) out.mcpForward = mcpForward;
  }
  return out as AgySettingsOverrides;
}

function parseQuotaBridgeTokenInfo(raw: unknown): AgyQuotaBridgeTokenInfo {
  const record = isRecord(raw) ? raw : {};
  const source: AgyQuotaBridgeTokenSource =
    typeof record.source === "string" && VALID_TOKEN_SOURCES.has(record.source as AgyQuotaBridgeTokenSource)
      ? (record.source as AgyQuotaBridgeTokenSource)
      : "none";
  const masked = typeof record.masked === "string" && record.masked.trim() ? record.masked.trim() : undefined;
  return {
    configured: record.configured === true,
    source,
    readOnly: record.readOnly === true,
    ...(masked ? { masked } : {}),
  };
}

function parseAvailableMcpServers(raw: unknown): AgyAvailableMcpServer[] {
  if (!Array.isArray(raw)) return [];
  const servers: AgyAvailableMcpServer[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
    const type: AgyAvailableMcpServerType =
      typeof item.type === "string" && VALID_MCP_TYPES.has(item.type as AgyAvailableMcpServerType)
        ? (item.type as AgyAvailableMcpServerType)
        : "unknown";
    const status: AgyAvailableMcpServerStatus =
      typeof item.status === "string" && VALID_MCP_STATUSES.has(item.status as AgyAvailableMcpServerStatus)
        ? (item.status as AgyAvailableMcpServerStatus)
        : "unknown";
    servers.push({
      name: item.name.trim(),
      type,
      status,
      ...(typeof item.disabled === "boolean" ? { disabled: item.disabled } : {}),
      ...(typeof item.codemode === "boolean" ? { codemode: item.codemode } : {}),
      codeModeEligible: item.codeModeEligible === true,
      forwardEligible: item.forwardEligible === true,
    });
  }
  return servers;
}

/** Parses an `AgyRpc.getSettings` response payload. */
export function parseSettingsSnapshot(raw: unknown): AgySettingsSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = !isRecord(raw.effective) && isRecord(raw.data) ? raw.data : raw;
  const effective = parseEffectiveSettings(payload.effective);
  if (!effective) return undefined;
  const updatedAt =
    typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now();
  return {
    effective,
    overrides: parseSettingsOverrides(payload.overrides),
    quotaBridgeToken: parseQuotaBridgeTokenInfo(payload.quotaBridgeToken),
    availableMcpServers: parseAvailableMcpServers(payload.availableMcpServers),
    updatedAt,
  };
}

/** Parses an `updateSettings`, `resetSettings`, or `settings_changed` payload. */
export function parseSettingsChangedEvent(raw: unknown): AgySettingsChangedEvent | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = !isRecord(raw.effective) && isRecord(raw.data) ? raw.data : raw;
  const snapshot = parseSettingsSnapshot(payload);
  if (!snapshot) return undefined;
  return {
    ...snapshot,
    requiresRefresh: payload.requiresRefresh === true,
    changedKeys: parseStringArray(payload.changedKeys),
  };
}

/**
 * Subscribes to `rpc.agy-client.settings_changed` over the host's auto-reconnecting
 * `server.data` stream (`on` or `listen`), returning an idempotent cleanup function.
 */
export function subscribeAgySettingsChanged(
  data: RpcEventStreamSource | undefined,
  onSettingsChanged: (event: AgySettingsChangedEvent) => void,
): () => void {
  if (!data) return () => {};
  let active = true;
  const cleanups: Array<() => void> = [];

  const handleEvent = (event: unknown) => {
    if (!active) return;
    const parsed = parseSettingsChangedEvent(event);
    if (parsed) onSettingsChanged(parsed);
  };

  if (typeof data.on === "function") {
    const dispose = data.on(AGY_RPC_EVENT_TYPES.settingsChanged, handleEvent);
    if (typeof dispose === "function") cleanups.push(dispose);
  } else if (typeof data.listen === "function") {
    const dispose = data.listen((entry) => {
      if (!active) return;
      const details = entry?.details;
      const type = typeof details?.type === "string" ? details.type : entry?.name;
      if (type === AGY_RPC_EVENT_TYPES.settingsChanged) {
        handleEvent(details);
      }
    });
    if (typeof dispose === "function") cleanups.push(dispose);
  }

  return () => {
    if (!active) return;
    active = false;
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        // Ignore listener teardown errors.
      }
    }
  };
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
      parts.push("codemode: false");
    } else if (!server.codeModeEligible) {
      parts.push("local stdio only");
    }
  } else if (!server.forwardEligible) {
    parts.push("not eligible for forwarding");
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
  const nextAllow = parseStringArray(allow).filter((name) => name !== target);
  const nextDeny = parseStringArray(deny).filter((name) => name !== target);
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
    return `Locked by OPENCODE_AGY_QUOTA_BRIDGE_TOKEN${maskedText}. Unset the environment variable to manage the token here.`;
  }
  if (tokenInfo.configured && tokenInfo.source === "storage") {
    return `Saved token override${maskedText}. Enter a new token (min ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} chars) to replace it, or clear the override.`;
  }
  if (tokenInfo.configured && tokenInfo.source === "config") {
    return `Configured via opencode.jsonc${maskedText}. Enter a new token (min ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} chars) to override it.`;
  }
  return `No static token configured (using auto-generated ephemeral token). Enter at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters to set one.`;
}

/** Validates a new quota bridge token draft before sending it over RPC. */
export function validateQuotaBridgeTokenInput(rawInput: string): {
  readonly valid: boolean;
  readonly trimmed: string;
  readonly error?: string;
} {
  const trimmed = rawInput.trim();
  if (trimmed.length < QUOTA_BRIDGE_TOKEN_MIN_LENGTH) {
    return {
      valid: false,
      trimmed,
      error: `Token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`,
    };
  }
  return { valid: true, trimmed };
}

/** Extracts a concise user-facing error message from `AgyRpc` `settings_error` or generic failures. */
export function formatSettingsError(err: unknown): string {
  if (isRecord(err) && isRecord(err.data)) {
    const code = typeof err.data.code === "string" ? err.data.code : undefined;
    const dataMsg = typeof err.data.message === "string" ? err.data.message.trim() : "";
    if (dataMsg) return dataMsg;
    if (code === "token_env_locked") {
      return "Quota bridge token is locked by OPENCODE_AGY_QUOTA_BRIDGE_TOKEN.";
    }
    if (code === "invalid_token") {
      return `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`;
    }
    if (code === "invalid_auth_method") {
      return "Invalid authentication method.";
    }
  }
  return formatRpcError(err);
}

/** Counts active persisted setting overrides across all sections. */
export function countSettingsOverrides(overrides: AgySettingsOverrides | undefined): number {
  if (!overrides) return 0;
  let count = 0;
  if (overrides.tui) {
    if (overrides.tui.quotaIndicator !== undefined) count += 1;
    if (overrides.tui.sidebar !== undefined) count += 1;
    if (overrides.tui.commands !== undefined) count += 1;
  }
  if (overrides.gui) {
    if (overrides.gui.quotaPill !== undefined) count += 1;
    if (overrides.gui.commands !== undefined) count += 1;
  }
  if (overrides.updates?.autoCheck !== undefined) count += 1;
  if (overrides.codeMode) {
    if (overrides.codeMode.enabled !== undefined) count += 1;
    if (overrides.codeMode.mcpAllow !== undefined) count += 1;
    if (overrides.codeMode.mcpDeny !== undefined) count += 1;
  }
  if (overrides.skills !== undefined) count += 1;
  if (overrides.worktrees !== undefined) count += 1;
  if (overrides.quotaBridge) {
    if (overrides.quotaBridge.enabled !== undefined) count += 1;
    if (overrides.quotaBridge.hasTokenOverride === true) count += 1;
  }
  if (overrides.authMethod !== undefined) count += 1;
  if (overrides.mcpForward) {
    if (overrides.mcpForward.enabled !== undefined) count += 1;
    if (overrides.mcpForward.allow !== undefined) count += 1;
    if (overrides.mcpForward.deny !== undefined) count += 1;
  }
  return count;
}

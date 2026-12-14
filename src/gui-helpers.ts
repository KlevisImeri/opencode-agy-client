/**
 * Pure helpers behind the `./gui-experimental` OpenCode v2 GUI plugin entry.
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
} from "./rpc.js";
import {
  AGY_COMMAND_DESCRIPTORS,
  AGY_SETTINGS_CONTROL_ROWS,
  AUTH_METHOD_SELECT_OPTIONS as SHARED_AUTH_METHOD_OPTIONS,
  AUTO_UPDATE_COMMAND_TITLES,
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  TUI_QUOTA_INDICATOR_SELECT_OPTIONS as SHARED_QUOTA_INDICATOR_OPTIONS,
  buildMcpServerRowEntries,
  formatBadgeReset,
  formatCompactCooldown,
  formatQuotaBadge,
  formatSidebarAlert,
  normalizeQuotaEntries,
  parseQuotaResponse,
  parseStatusResponse,
  quotaIndicatorToSelectValue,
  quotaLevel,
  resolveActiveBlockForBadge,
  resolveQuotaBridgePortState,
  resolveQuotaBridgeTokenState,
  selectValueToQuotaIndicator,
  type AgyBlockState,
  type QuotaBadgeLevel,
  type QuotaBadgeView,
  type QuotaEntryLike,
  type RpcEventStreamSource,
  type ServerConnectedSource,
} from "./tui-helpers.js";

export {
  AGY_COMMAND_DESCRIPTORS,
  AGY_SETTINGS_CONTROL_ROWS,
  AUTO_UPDATE_COMMAND_TITLES,
  parseQuotaResponse,
  parseStatusResponse,
  quotaIndicatorToSelectValue,
  selectValueToQuotaIndicator,
};
export type { AgyCommandDescriptor, AgyCommandSection, AgySettingsControlSpec, TuiQuotaIndicatorSelectValue } from "./tui-helpers.js";

export const GUI_PROVIDER_ID = "agy-client";
export type GuiStatusResponse = ReturnType<typeof parseStatusResponse>;
export type GuiQuotaResponse = ReturnType<typeof parseQuotaResponse>;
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
  readonly idleIcon?: IconName;
  readonly block?: AgyBlockState;
  readonly alert?: string;
  readonly updateAvailable?: boolean;
  readonly nowMs?: number;
  readonly actions: GuiComposerPillActions;
}

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function resolveGuiSessionDirectory(session: GuiSessionLike | undefined): string | undefined {
  return nonEmpty(session?.location?.directory) ?? nonEmpty(session?.directory);
}

export function toGuiServerConnection(
  serverId: string,
  ref: GuiServerRefLike | undefined,
  fallbackClient: OpenCodeClient,
): GuiServerConnection | undefined {
  if (!ref || ref.connected !== true) return undefined;
  return { serverId, connected: true, client: ref.client ?? fallbackClient, ...(ref.data ? { data: ref.data } : {}) };
}

export function resolveGuiServerConnection(
  session: GuiSessionLike | undefined,
  servers: GuiServersRegistryLike | undefined,
  fallbackClient: OpenCodeClient,
): GuiServerConnection | undefined {
  if (!session) return undefined;
  const ss = session.server;
  const rawId = nonEmpty(ss?.id) ?? "";
  const live = (rawId ? servers?.get(rawId) : undefined) ?? ss;
  if (!live) return undefined;
  const serverId = nonEmpty(live.id) ?? (rawId || "default");
  return toGuiServerConnection(serverId, { ...live, client: live.client ?? ss?.client, data: live.data ?? ss?.data }, fallbackClient);
}

export const isSameGuiServerConnection = (a: GuiServerConnection, b: GuiServerConnection): boolean =>
  a.serverId === b.serverId && a.connected === b.connected && a.client === b.client && a.data === b.data;

export function combineAbortSignals(...signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (active.length <= 1) return active[0];
  return active.find((s) => s.aborted) ?? (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function" ? AbortSignal.any(active) : active[0]);
}

export function buildGuiRpcOptions(directory: string | undefined, signal: AbortSignal | undefined): RpcCallOptions | undefined {
  return !directory && !signal ? undefined : { ...(directory ? { location: { directory } } : {}), ...(signal ? { signal } : {}) };
}

export function resolveGuiRpcTarget(
  session: GuiSessionLike | undefined,
  fallbackClient: OpenCodeClient,
  signal?: AbortSignal,
): GuiRpcTarget {
  const directory = resolveGuiSessionDirectory(session);
  const sessionID = nonEmpty(session?.id);
  const options = buildGuiRpcOptions(directory, signal);
  return {
    client: session?.server?.client ?? fallbackClient,
    serverId: nonEmpty(session?.server?.id) ?? "default",
    ...(sessionID ? { sessionID } : {}),
    ...(directory ? { directory } : {}),
    ...(options ? { options } : {}),
  };
}

export interface GuiQuotaRequest {
  readonly serverId: string;
  readonly directory?: string;
  readonly refreshTick: number;
}

export function resolveGuiQuotaRequest(serverId: string | undefined, directory: string | undefined, refreshTick: number): GuiQuotaRequest {
  const dir = nonEmpty(directory);
  return { serverId: nonEmpty(serverId) ?? "default", ...(dir ? { directory: dir } : {}), refreshTick };
}

export const isSameGuiQuotaRequest = (a: GuiQuotaRequest, b: GuiQuotaRequest): boolean =>
  a.serverId === b.serverId && a.directory === b.directory && a.refreshTick === b.refreshTick;

export function selectServerQuotaEntries(
  serverId: string,
  fetched: GuiQuotaSnapshot | undefined,
  manual: GuiQuotaSnapshot | undefined,
  ...extra: ReadonlyArray<GuiQuotaSnapshot | undefined>
): readonly QuotaEntryLike[] {
  const cands = [fetched, manual, ...extra]
    .filter((s): s is GuiQuotaSnapshot => s !== undefined && s.serverId === serverId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return cands[0]?.entries ?? [];
}

export const quotaLevelToPillTone = (level: QuotaBadgeLevel): ComposerPillTone =>
  level === "low" ? "danger" : level === "warn" ? "warning" : "success";
const quotaLevelToPillIcon = (level: QuotaBadgeLevel): IconName =>
  level === "low" ? "circle-exclamation" : level === "warn" ? "warning" : "status";

export const formatGuiPillLabel = (badge: QuotaBadgeView): string =>
  `${badge.prefix.trim()}${badge.pctText}${badge.resetText}`;
export const formatGuiQuotaRowDetail = (badge: QuotaBadgeView): string =>
  `${badge.pctText.trim()}${badge.resetText}`;

export function buildComposerPillView(input: GuiComposerPillInput): ComposerPillView | undefined {
  if (input.providerID !== GUI_PROVIDER_ID) return undefined;
  const nowMs = input.nowMs ?? Date.now();
  const alertInput = { block: input.block, alert: input.alert };
  const activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  const sidebarAlert = formatSidebarAlert(input.alert, input.block, nowMs);
  const quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs, alertInput);
  const idleIcon: IconName = input.idleIcon ?? "status";

  const capsule = quotaBadge
    ? { label: formatGuiPillLabel(quotaBadge), icon: quotaBadge.level === "ok" ? idleIcon : quotaLevelToPillIcon(quotaBadge.level), tone: quotaLevelToPillTone(quotaBadge.level), quotaDetail: formatGuiQuotaRowDetail(quotaBadge) }
    : sidebarAlert || input.hasError
      ? { label: "AGY", icon: "warning" as IconName, tone: "warning" as ComposerPillTone, quotaDetail: "unavailable" }
      : { label: input.loading ? "AGY …" : "AGY", icon: idleIcon, tone: undefined, quotaDetail: input.loading ? "loading…" : undefined };

  const alertDetail =
    activeBlock?.kind === "tos_disabled" ? "ToS" : activeBlock?.kind === "cooldown" ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}` : undefined;

  const rows: ComposerPillRow[] = [
    ...(sidebarAlert
      ? [{
          id: "alert",
          label: sidebarAlert.text,
          icon: (sidebarAlert.level === "low" ? "circle-exclamation" : "warning") as IconName,
          tone: (sidebarAlert.level === "low" ? "danger" : "warning") as ComposerPillTone,
          ...(alertDetail ? { detail: alertDetail } : {}),
        }]
      : []),
    ...normalizeQuotaEntries(input.entries).map((item) => {
      const level = quotaLevel(item.pct);
      return {
        id: `bucket-${item.index}`,
        label: item.label,
        icon: quotaLevelToPillIcon(level),
        tone: quotaLevelToPillTone(level),
        detail: `${item.pct}%${formatBadgeReset(item.entry, item.pct, nowMs)}`,
      };
    }),
    { id: "status", label: "Show status", icon: "info", run: input.actions.showStatus },
    { id: "status-verbose", label: "Show verbose status", icon: "code-lines", run: input.actions.showVerboseStatus },
    { id: "quota", label: "Show quota", icon: "speed-test", ...(capsule.quotaDetail ? { detail: capsule.quotaDetail } : {}), ...(capsule.tone ? { tone: capsule.tone } : {}), run: input.actions.showQuota },
    { id: "refresh", label: "Refresh ACP session", icon: "refresh", run: input.actions.refreshSession },
    ...(input.actions.checkForUpdates
      ? [
          input.updateAvailable
            ? { id: "update", label: "Update available", detail: "Install", icon: "download" as IconName, tone: "success" as ComposerPillTone, run: input.actions.checkForUpdates }
            : { id: "update", label: "Check for updates", icon: "download" as IconName, run: input.actions.checkForUpdates },
        ]
      : []),
  ];

  return { label: capsule.label, icon: capsule.icon, ...(capsule.tone ? { tone: capsule.tone } : {}), title: "Antigravity", rows };
}

export const AGY_SETTINGS_PAGE_ID = "antigravity" as const;
export type McpServerAccessMode = "default" | "allow" | "deny";

export const TUI_QUOTA_INDICATOR_SELECT_OPTIONS: readonly UiSelectOption<"auto" | "true" | "false">[] = SHARED_QUOTA_INDICATOR_OPTIONS;
export const AUTH_METHOD_SELECT_OPTIONS: readonly UiSelectOption<AgyAuthMethodSetting>[] = SHARED_AUTH_METHOD_OPTIONS;
export const MCP_ACCESS_SELECT_OPTIONS: readonly UiSelectOption<McpServerAccessMode>[] = [
  { value: "default", label: "Default" },
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" },
];

const PAGE_SEARCH_ENTRY: SettingEntry = {
  id: AGY_SETTINGS_PAGE_ID,
  title: "Antigravity",
  description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings",
  keywords: "antigravity agy acp plugin settings",
};

const EXTRA_SEARCH_ENTRIES: readonly SettingEntry[] = [
  { id: "agy-updates-check-now", title: "Check for updates", description: "Check npm for a newer opencode-agy-client release and install if available", keywords: "antigravity agy update upgrade version check now" },
  { id: "agy-codemode-mcp", title: "Code Mode MCP access", description: "Choose which read-only OpenCode MCP servers are allowed or denied in Code Mode", keywords: "antigravity agy codemode mcpAllow mcpDeny allowlist denylist mcp servers" },
  { id: "agy-quota-bridge-token", title: "Quota bridge access token", description: "Manage the optional fixed access token for the local quota bridge", keywords: "antigravity agy quotaBridge token secret bearer auth" },
  { id: "agy-quota-bridge-port", title: "Quota bridge port", description: "Use a fixed localhost port (1 to 65535) for the local quota bridge, or an automatic localhost port", keywords: "antigravity agy quotaBridge port localhost http fixed auto" },
  { id: "agy-settings-reset", title: "Reset Antigravity settings", description: "Clear saved settings and revert to defaults", keywords: "antigravity agy reset defaults saved clear" },
];

export const AGY_SETTINGS_SEARCH_ENTRIES: readonly SettingEntry[] = [
  PAGE_SEARCH_ENTRY,
  ...AGY_SETTINGS_CONTROL_ROWS.map((c) => ({
    id: c.id,
    title: c.title,
    description: c.searchDesc ?? c.description.replace(/\.$/, ""),
    keywords: c.keywords,
  })),
  ...EXTRA_SEARCH_ENTRIES,
];

export function resolveGuiSettingsServerConnection(
  session: GuiSessionLike | undefined,
  servers: GuiServersRegistryLike | undefined,
  fallbackClient: OpenCodeClient,
): GuiServerConnection | undefined {
  const fromSession = resolveGuiServerConnection(session, servers, fallbackClient);
  if (fromSession) return fromSession;
  const ids = ["sidecar", ...(typeof servers?.list === "function" ? servers.list() : [])];
  for (const id of ids) {
    const candidate = servers?.get(id);
    const conn = candidate && toGuiServerConnection(nonEmpty(candidate.id) ?? id, candidate, fallbackClient);
    if (conn) return conn;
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

export function describeAvailableMcpServer(server: AgyAvailableMcpServer, scope: "codeMode" | "mcpForward"): string {
  const parts: string[] = [server.type, server.status];
  if (server.disabled === true) parts.push("disabled in config");
  if (scope === "codeMode") {
    if (server.codemode === false) parts.push("disabled by codemode: false");
    else if (!server.codeModeEligible) parts.push("requires a local stdio server");
  } else if (!server.forwardEligible) {
    parts.push("not available for forwarding");
  }
  return parts.join(" · ");
}

export function buildMcpServerRows(
  availableServers: readonly AgyAvailableMcpServer[],
  allow: readonly string[],
  deny: readonly string[],
  scope: "codeMode" | "mcpForward",
): GuiMcpServerRowModel[] {
  return buildMcpServerRowEntries(availableServers, allow, deny, scope).map((entry) => {
    const mode: McpServerAccessMode = entry.deny ? "deny" : entry.allow ? "allow" : "default";
    return {
      name: entry.name,
      mode,
      available: entry.available,
      eligible: entry.eligible,
      description: entry.server
        ? describeAvailableMcpServer(entry.server, scope)
        : `Configured in ${mode} list (not currently in OpenCode MCP config)`,
    };
  });
}

export function applyMcpServerMode(
  allow: readonly string[],
  deny: readonly string[],
  serverName: string,
  mode: McpServerAccessMode,
): { readonly allow: string[]; readonly deny: string[] } {
  const target = serverName.trim();
  const dedupe = (arr: readonly string[]) => [...new Set(arr.map((x) => x.trim()).filter(Boolean))].filter((x) => x !== target);
  const nextAllow = dedupe(allow), nextDeny = dedupe(deny);
  if (target) {
    if (mode === "allow") nextAllow.push(target);
    if (mode === "deny") nextDeny.push(target);
  }
  return { allow: nextAllow, deny: nextDeny };
}

export function formatQuotaBridgeTokenDescription(tokenInfo: AgyQuotaBridgeTokenInfo): string {
  const state = resolveQuotaBridgeTokenState(tokenInfo);
  const masked = tokenInfo.masked ? ` (${tokenInfo.masked})` : "";
  if (state.kind === "env") {
    return `Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_TOKEN${masked}. Read-only; unset the environment variable to manage the token here.`;
  }
  if (state.kind === "stored" && tokenInfo.configured) {
    return `Saved token${masked}. Enter a new token (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters) to replace it, or clear it below.`;
  }
  return `No fixed token set (using a temporary per-session token). Enter at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters to set one.`;
}

export function formatQuotaBridgePortDescription(portInfo: AgyQuotaBridgePortInfo): string {
  const shownPort = portInfo.port > 0 ? String(portInfo.port) : "Auto (OS-assigned)";
  const st = resolveQuotaBridgePortState(portInfo);
  if (st === "env") return `Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_PORT (${shownPort}). Read-only; unset the environment variable to manage the port here.`;
  if (st === "stored") return `Fixed localhost port ${shownPort}. Enter a new port from 1 to 65535, or 0 to use Auto.`;
  return "Automatic localhost port. Enter a number from 1 to 65535 to set a fixed port, or 0 for Auto.";
}

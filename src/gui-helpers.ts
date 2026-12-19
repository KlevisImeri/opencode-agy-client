/**
 * Pure GUI helpers shared with the Rune Desktop plugin (`src/rune/`).
 */

import { type AgyAvailableMcpServer, type AgyQuotaBridgePortInfo, type AgyQuotaBridgeTokenInfo } from "./rpc.js";
import {
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  buildMcpServerRowEntries,
  formatBadgeReset,
  formatCompactCooldown,
  formatQuotaBadge,
  formatSidebarAlert,
  normalizeQuotaEntries,
  quotaLevel,
  resolveActiveBlockForBadge,
  resolveQuotaBridgePortState,
  resolveQuotaBridgeTokenState,
  type AgyBlockState,
  type QuotaBadgeView,
  type QuotaEntryLike,
} from "./tui-helpers.js";

export type ComposerPillTone = "success" | "warning" | "danger" | "accent";
export type IconName = string;
export interface UiSelectOption<Value extends string = string> {
  readonly value: Value;
  readonly label: string;
}
export interface ComposerPillRow {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconName;
  readonly tone?: ComposerPillTone;
  readonly detail?: string;
  readonly run?: () => void;
}
export interface ComposerPillView {
  readonly label: string;
  readonly icon?: IconName;
  readonly tone?: ComposerPillTone;
  readonly title?: string;
  readonly rows?: ComposerPillRow[];
}

export const GUI_PROVIDER_ID = "agy-client";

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
  readonly actions: {
    readonly showStatus: () => void;
    readonly showVerboseStatus: () => void;
    readonly showQuota: () => void;
    readonly refreshSession: () => void;
    readonly checkForUpdates?: () => void;
  };
}

export const formatGuiPillLabel = (badge: QuotaBadgeView): string => `${badge.prefix.trim()}${badge.pctText}${badge.resetText}`;
export const formatGuiQuotaRowDetail = (badge: QuotaBadgeView): string => `${badge.pctText.trim()}${badge.resetText}`;

export type GuiComposerPillCapsuleInput = Omit<GuiComposerPillInput, "actions">;

export interface ComposerPillCapsuleState {
  readonly label: string;
  readonly icon: IconName;
  readonly tone?: ComposerPillTone;
  readonly title: string;
  readonly quotaDetail?: string;
  readonly quotaBadge?: QuotaBadgeView;
  readonly sidebarAlert?: ReturnType<typeof formatSidebarAlert>;
  readonly activeBlock?: AgyBlockState;
}

export function computeComposerPillCapsule(input: GuiComposerPillCapsuleInput, nowMs = input.nowMs ?? Date.now()): ComposerPillCapsuleState | undefined {
  if (input.providerID !== GUI_PROVIDER_ID) return undefined;
  const alertInput = { block: input.block, alert: input.alert };
  const activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  const sidebarAlert = formatSidebarAlert(input.alert, input.block, nowMs);
  const quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs, alertInput);
  const idleIcon: IconName = input.idleIcon ?? "status";

  const capsule = quotaBadge
    ? quotaBadge.isAlert
      ? { label: formatGuiPillLabel(quotaBadge), icon: (quotaBadge.level === "low" ? "circle-exclamation" : "warning") as IconName, tone: (quotaBadge.level === "low" ? "danger" : "warning") as ComposerPillTone, quotaDetail: formatGuiQuotaRowDetail(quotaBadge) }
      : { label: formatGuiPillLabel(quotaBadge), icon: idleIcon, tone: undefined, quotaDetail: formatGuiQuotaRowDetail(quotaBadge) }
    : sidebarAlert || input.hasError
      ? { label: "AGY", icon: "warning" as IconName, tone: "warning" as ComposerPillTone, quotaDetail: "unavailable" }
      : { label: input.loading ? "AGY …" : "AGY", icon: idleIcon, tone: undefined, quotaDetail: input.loading ? "loading…" : undefined };

  return {
    label: capsule.label,
    icon: capsule.icon,
    ...(capsule.tone !== undefined ? { tone: capsule.tone } : {}),
    title: "Antigravity",
    ...(capsule.quotaDetail !== undefined ? { quotaDetail: capsule.quotaDetail } : {}),
    ...(quotaBadge !== undefined ? { quotaBadge } : {}),
    ...(sidebarAlert !== undefined ? { sidebarAlert } : {}),
    ...(activeBlock !== undefined ? { activeBlock } : {}),
  };
}

export function buildComposerPillCapsule(input: GuiComposerPillCapsuleInput): Omit<ComposerPillView, "rows"> | undefined {
  const capsule = computeComposerPillCapsule(input);
  if (!capsule) return undefined;
  return {
    label: capsule.label,
    icon: capsule.icon,
    ...(capsule.tone !== undefined ? { tone: capsule.tone } : {}),
    title: capsule.title,
  };
}

export function buildComposerPillView(input: GuiComposerPillInput): ComposerPillView | undefined {
  const nowMs = input.nowMs ?? Date.now();
  const capsule = computeComposerPillCapsule(input, nowMs);
  if (!capsule) return undefined;
  const { activeBlock, sidebarAlert } = capsule;

  const alertDetail = activeBlock?.kind === "tos_disabled" ? "ToS" : activeBlock?.kind === "cooldown" ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}` : undefined;

  const rows: ComposerPillRow[] = [
    ...(sidebarAlert
      ? [{ id: "alert", label: sidebarAlert.text, icon: (sidebarAlert.level === "low" ? "circle-exclamation" : "warning") as IconName, tone: (sidebarAlert.level === "low" ? "danger" : "warning") as ComposerPillTone, ...(alertDetail ? { detail: alertDetail } : {}) }]
      : []),
    ...normalizeQuotaEntries(input.entries).map((item) => ({
      id: `bucket-${item.index}`, label: item.label, icon: "status" as IconName, detail: `${item.pct}%${formatBadgeReset(item.entry, item.pct, nowMs)}`,
    })),
    { id: "status", label: "Show status", icon: "info", run: input.actions.showStatus },
    { id: "status-verbose", label: "Show verbose status", icon: "code-lines", run: input.actions.showVerboseStatus },
    { id: "quota", label: "Show quota", icon: "speed-test", ...(capsule.quotaDetail ? { detail: capsule.quotaDetail } : {}), ...(capsule.tone ? { tone: capsule.tone } : {}), run: input.actions.showQuota },
    { id: "refresh", label: "Refresh session", icon: "refresh", run: input.actions.refreshSession },
    ...(input.actions.checkForUpdates
      ? [input.updateAvailable ? { id: "update", label: "Update available", detail: "Install", icon: "download" as IconName, tone: "success" as ComposerPillTone, run: input.actions.checkForUpdates } : { id: "update", label: "Check for updates", icon: "download" as IconName, run: input.actions.checkForUpdates }]
      : []),
  ];

  return { label: capsule.label, icon: capsule.icon, ...(capsule.tone ? { tone: capsule.tone } : {}), title: capsule.title, rows };
}

export interface ModelCatalogEntryLike {
  readonly providerId?: string;
  readonly modelId?: string;
}

export interface ModelQuotaBadge {
  readonly providerId: string;
  readonly modelId: string;
  readonly label: string;
  readonly critical: boolean;
}

export function buildModelQuotaBadges(
  models: readonly ModelCatalogEntryLike[] | undefined | null,
  entries: readonly QuotaEntryLike[] | undefined | null,
  blockState?: AgyBlockState | { readonly block?: AgyBlockState; readonly alert?: string } | string,
  nowMs?: number,
  alert?: string,
): ModelQuotaBadge[] {
  if (!Array.isArray(models)) return [];
  let block: AgyBlockState | undefined;
  let alertText: string | undefined = alert;
  if (typeof blockState === "string") {
    alertText = blockState;
  } else if (blockState && typeof blockState === "object") {
    if ("kind" in blockState) {
      block = blockState as AgyBlockState;
    } else {
      block = blockState.block;
      if (typeof blockState.alert === "string") alertText = blockState.alert;
    }
  }
  const safeEntries: readonly QuotaEntryLike[] = Array.isArray(entries) ? entries : [];
  const effectiveNowMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const active = resolveActiveBlockForBadge({ block, alert: alertText }, effectiveNowMs);
  type ModelClassKey = "claude-gpt" | "gemini" | "other";
  const classCache = new Map<ModelClassKey, { readonly label: string; readonly critical: boolean } | undefined>();
  const badgeForClass = (classKey: ModelClassKey): { readonly label: string; readonly critical: boolean } | undefined => {
    if (classCache.has(classKey)) return classCache.get(classKey);
    let result: { readonly label: string; readonly critical: boolean } | undefined;
    if (active) {
      result = active.kind === "tos_disabled"
        ? { label: "disabled", critical: true }
        : { label: `paused${formatCompactCooldown(active.untilMs, effectiveNowMs)}`.trim(), critical: true };
    } else {
      const pattern = classKey === "claude-gpt" ? /claude|gpt/i : classKey === "gemini" ? /gemini/i : undefined;
      let selected = safeEntries;
      if (pattern) {
        const filtered = safeEntries.filter((entry) => pattern.test(`${entry.label ?? ""} ${entry.name ?? ""}`));
        if (filtered.length > 0) selected = filtered;
      }
      const lowest = normalizeQuotaEntries(selected).reduce<ReturnType<typeof normalizeQuotaEntries>[number] | undefined>(
        (best, cur) => (!best || cur.remaining < best.remaining ? cur : best),
        undefined,
      );
      if (lowest) {
        const label = `${lowest.pct}%${formatBadgeReset(lowest.entry, lowest.pct, effectiveNowMs)}`.trim();
        if (label) result = { label, critical: quotaLevel(lowest.pct, lowest.entry, effectiveNowMs) === "low" };
      }
    }
    classCache.set(classKey, result);
    return result;
  };
  const badges: ModelQuotaBadge[] = [];
  for (const model of models) {
    if (!model || model.providerId !== GUI_PROVIDER_ID || typeof model.modelId !== "string" || model.modelId === "") continue;
    const modelIdKey = model.modelId.toLowerCase();
    const classKey: ModelClassKey = modelIdKey.includes("claude") || modelIdKey.includes("gpt")
      ? "claude-gpt"
      : modelIdKey.includes("gemini") || modelIdKey.includes("orchestrator")
        ? "gemini"
        : "other";
    const precomputed = badgeForClass(classKey);
    if (!precomputed) continue;
    badges.push({
      providerId: model.providerId,
      modelId: model.modelId,
      label: precomputed.label,
      critical: precomputed.critical,
    });
  }
  return badges;
}

export type McpServerAccessMode = "default" | "allow" | "deny";

export const MCP_ACCESS_SELECT_OPTIONS: readonly UiSelectOption<McpServerAccessMode>[] = [
  { value: "default", label: "Default" },
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" },
];

function describeAvailableMcpServer(server: AgyAvailableMcpServer, scope: "codeMode" | "mcpForward"): string {
  const parts: string[] = [server.type, server.status];
  if (server.disabled === true) parts.push("disabled in config");
  if (scope === "codeMode") {
    if (server.codemode === false) parts.push("disabled by codemode: false");
    else if (!server.codeModeEligible) parts.push("not available in Code Mode");
  } else if (!server.forwardEligible) {
    parts.push("not available for forwarding");
  }
  return parts.join(" · ");
}

export function buildMcpServerRows(availableServers: readonly AgyAvailableMcpServer[], allow: readonly string[], deny: readonly string[], scope: "codeMode" | "mcpForward") {
  return buildMcpServerRowEntries(availableServers, allow, deny, scope).map((entry) => {
    const mode: McpServerAccessMode = entry.deny ? "deny" : entry.allow ? "allow" : "default";
    return {
      name: entry.name, mode, available: entry.available, eligible: entry.eligible,
      description: entry.server ? describeAvailableMcpServer(entry.server, scope) : `In ${mode} list (not in OpenCode MCP config)`,
    };
  });
}

export function applyMcpServerMode(allow: readonly string[], deny: readonly string[], serverName: string, mode: McpServerAccessMode): { readonly allow: string[]; readonly deny: string[] } {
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
  if (state.kind === "env") return `Read-only. Set by OPENCODE_AGY_QUOTA_BRIDGE_TOKEN${masked}. Remove that variable to edit the token here.`;
  if (state.kind === "stored" && tokenInfo.configured) return `Saved token${masked}. Enter ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH}+ characters to replace it, or click Clear.`;
  return `Using a temporary session token. Enter ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH}+ characters to set a fixed token.`;
}

export function formatQuotaBridgePortDescription(portInfo: AgyQuotaBridgePortInfo): string {
  const shownPort = portInfo.port > 0 ? String(portInfo.port) : "Auto";
  const st = resolveQuotaBridgePortState(portInfo);
  if (st === "env") return `Read-only. Set by OPENCODE_AGY_QUOTA_BRIDGE_PORT (${shownPort}). Remove that variable to edit the port here.`;
  return st === "stored"
    ? `Fixed localhost port ${shownPort}. Enter 1 to 65535, or 0 for Auto.`
    : "Automatic localhost port. Enter 1 to 65535 to set a fixed port, or 0 for Auto.";
}

/**
 * Pure helpers behind the `./tui` plugin entry and shared UI primitives.
 */

import {
  type AgyAuthMethodSetting,
  type AgyAvailableMcpServer,
  type AgyBlockKind,
  type AgyBlockState,
  type AgyEffectiveSettings,
  type AgyQuotaBridgePortInfo,
  type AgyQuotaBridgePortSource,
  type AgyQuotaBridgeTokenInfo,
  type AgyQuotaBridgeTokenSource,
  type AgyQuotaIndicatorSetting,
  type AgySettingsChangedEvent,
  type AgySettingsErrorCode,
  type AgySettingsOverrides,
  type AgySettingsSnapshot,
  type AgyTuiSettings,
  type AgyUpdateSettingsInput,
} from "./rpc.js";
import { AGY_RPC_EVENT_TYPES, QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "./rpc-events.js";
import type { Plugin } from "@opencode/plugin";

export { QUOTA_BRIDGE_TOKEN_MIN_LENGTH };
export type { AgyBlockState };

export interface AgyTuiOptions {
  readonly enabled: boolean;
  readonly commands: boolean;
  readonly quotaIndicator: "auto" | boolean;
  readonly sidebar: boolean;
}

export type QuotaBadgeLevel = "ok" | "warn" | "low";
export type AlertSeverity = "tos_disabled" | "cooldown" | "other";

export interface QuotaEntryLike {
  readonly name: string;
  readonly percentRemaining: number;
  readonly label: string;
  readonly resetTimeIso?: string;
}

export interface QuotaUpdatedEventPayload {
  readonly entries: readonly QuotaEntryLike[];
  readonly text: string;
  readonly updatedAt: number;
}

export interface QuotaBadgeView {
  readonly prefix: string;
  readonly filled: string;
  readonly empty: string;
  readonly pctText: string;
  readonly resetText: string;
  readonly level: QuotaBadgeLevel;
}

export interface QuotaSidebarRow {
  readonly key: string;
  readonly label: string;
  readonly filled: string;
  readonly empty: string;
  readonly pct: number;
  readonly pctText: string;
  readonly resetText: string;
  readonly level: QuotaBadgeLevel;
}

export interface QuotaSidebarAlert {
  readonly level: "warn" | "low";
  readonly text: string;
}

export interface QuotaSidebarView {
  readonly title: string;
  readonly rows: readonly QuotaSidebarRow[];
  readonly alert?: QuotaSidebarAlert;
}

export interface AgyStatusResponse {
  readonly summary: string;
  readonly markdown?: string;
  readonly block?: AgyBlockState;
}

export interface AgyQuotaResponse {
  readonly text: string;
  readonly entries: readonly QuotaEntryLike[];
}

const QUOTA_PLUGIN_PATTERN = /opencode-quota/i;
const TOS_DISABLED_PATTERN = /terms of service|account disabled|\btos\b|violation/i;
const COOLDOWN_PAUSE_PATTERN = /cooldown|paused|rate.?limit|429|resource_exhausted/i;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const normalizeSingleLine = (text: string): string =>
  text.split(/\r?\n/).map((p) => p.trim()).filter(Boolean).join(" ");

const optStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : []);
const unwrapData = (raw: unknown, markerKey: string): Record<string, unknown> | undefined => {
  if (!isRecord(raw)) return undefined;
  return raw[markerKey] === undefined && isRecord(raw.data) ? raw.data : raw;
};
const isBlockKind = (v: unknown): v is AgyBlockKind => v === "cooldown" || v === "tos_disabled" || v === "none";

/** Classifies a quota pause message; Terms of Service matches take priority over cooldowns. */
export function classifyAlertText(raw: string): AlertSeverity {
  if (TOS_DISABLED_PATTERN.test(raw)) return "tos_disabled";
  if (COOLDOWN_PAUSE_PATTERN.test(raw)) return "cooldown";
  return "other";
}

export function parseQuotaEntries(raw: unknown): QuotaEntryLike[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item) => isRecord(item) && typeof item.name === "string" && typeof item.label === "string" && typeof item.percentRemaining === "number",
  ) as QuotaEntryLike[];
}

export function parseStatusResponse(raw: unknown): AgyStatusResponse {
  const rec = isRecord(raw) ? raw : {};
  const summary = optStr(rec.summary) ?? "";
  const markdown = typeof rec.markdown === "string" && rec.markdown.trim() ? rec.markdown : undefined;
  const block = parseBlockState(rec.block);
  return {
    summary: summary || "No Antigravity status summary returned.",
    ...(markdown !== undefined ? { markdown } : {}),
    ...(block !== undefined ? { block } : {}),
  };
}

export function parseQuotaResponse(raw: unknown): AgyQuotaResponse {
  const rec = isRecord(raw) ? raw : {};
  return { text: typeof rec.text === "string" ? rec.text : "", entries: parseQuotaEntries(rec.entries) };
}

export function parseQuotaUpdatedEventData(raw: unknown, nowMs = Date.now()): QuotaUpdatedEventPayload | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = isRecord(raw.data) ? raw.data : raw;
  if (!Array.isArray(payload.entries)) return undefined;
  const updatedAt =
    typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) && payload.updatedAt > 0
      ? payload.updatedAt
      : nowMs;
  return {
    entries: parseQuotaEntries(payload.entries),
    text: typeof payload.text === "string" ? payload.text : "",
    updatedAt,
  };
}

export function parseBlockState(raw: unknown): AgyBlockState | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = !isBlockKind(raw.kind) && isRecord(raw.data) ? raw.data : raw;
  if (!isBlockKind(payload.kind)) return undefined;
  const message = optStr(payload.message);
  return {
    kind: payload.kind,
    ...(typeof payload.untilMs === "number" ? { untilMs: payload.untilMs } : {}),
    ...(message !== undefined ? { message: normalizeSingleLine(message) } : {}),
  };
}

export function isBlockActive(block: AgyBlockState | undefined, nowMs = Date.now()): boolean {
  if (!block || block.kind === "none") return false;
  if (block.kind === "tos_disabled") return true;
  return typeof block.untilMs === "number" && Number.isFinite(block.untilMs) ? nowMs < block.untilMs : true;
}

export type BlockTransition = "blocked" | "unblocked";
export interface BlockTransitionNotice {
  readonly transition: BlockTransition;
  readonly title: string;
  readonly message: string;
}

export function formatBlockTransitionNotice(
  previous: AgyBlockState | undefined,
  next: AgyBlockState | undefined,
  nowMs = Date.now(),
): BlockTransitionNotice | undefined {
  const wasBlocked = isBlockActive(previous, nowMs);
  const blocked = isBlockActive(next, nowMs);
  if (wasBlocked === blocked) return undefined;
  return blocked
    ? {
        transition: "blocked",
        title: "Antigravity paused",
        message:
          next?.kind === "tos_disabled"
            ? "Antigravity access is disabled on this account for a Terms of Service violation."
            : "Antigravity quota is paused for a cooldown.",
      }
    : { transition: "unblocked", title: "Antigravity resumed", message: "Antigravity quota requests are running again." };
}

export interface BlockAlertState {
  readonly block?: AgyBlockState;
  readonly alert?: string;
}

export type BlockAlertEvent =
  | { readonly kind: "state_changed"; readonly block: AgyBlockState }
  | { readonly kind: "quota_updated" }
  | { readonly kind: "session_reset" };

export interface BlockAlertTransition {
  readonly block: AgyBlockState;
  readonly alert: string;
  readonly wasBlocked: boolean;
  readonly isBlocked: boolean;
  readonly resumed: boolean;
  readonly notice?: BlockTransitionNotice;
}

const NO_BLOCK_STATE: AgyBlockState = { kind: "none" };

/** Computes the next block/alert state; a ToS latch survives `session_reset` while cooldowns clear. */
export function nextBlockAlertState(
  previous: BlockAlertState | undefined,
  event: BlockAlertEvent,
  nowMs = Date.now(),
): BlockAlertTransition {
  const previousBlock = previous?.block;
  const wasBlocked = isBlockActive(previousBlock, nowMs);
  let block: AgyBlockState = NO_BLOCK_STATE;
  let alert = "";
  let notice: BlockTransitionNotice | undefined;
  if (event.kind === "state_changed") {
    block = event.block;
    alert = block.kind === "none" ? "" : (block.message ?? "");
    notice = formatBlockTransitionNotice(previousBlock, block, nowMs);
  } else if (event.kind === "session_reset" && previousBlock?.kind === "tos_disabled") {
    block = previousBlock;
    alert = previous?.alert ?? block.message ?? "";
  }
  const blocked = isBlockActive(block, nowMs);
  return { block, alert, wasBlocked, isBlocked: blocked, resumed: wasBlocked && !blocked, ...(notice ? { notice } : {}) };
}

export interface SessionResetEventPayload {
  readonly sessionID?: string;
  readonly directory?: string;
}

export const SESSION_RESET_TOAST_MESSAGE = "ACP session reset.";

export function parseSessionResetEvent(raw: unknown): SessionResetEventPayload | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = isRecord(raw.data) ? raw.data : raw;
  const sessionID = optStr(payload.sessionID);
  const directory = optStr(payload.directory);
  return { ...(sessionID !== undefined ? { sessionID } : {}), ...(directory !== undefined ? { directory } : {}) };
}

export function extractBlockStateFromRpcError(err: unknown): AgyBlockState {
  const message = formatRpcError(err);
  if (isRecord(err) && isRecord(err.data) && isBlockKind(err.data.kind) && err.data.kind !== "none") {
    const u = err.data.untilMs;
    return {
      kind: err.data.kind,
      ...(typeof u === "number" && Number.isFinite(u) && u > 0 ? { untilMs: u } : {}),
      message,
    };
  }
  const severity = classifyAlertText(message);
  return severity === "other" ? { kind: "none", message } : { kind: severity, message };
}

export function formatDurationMinutes(totalMinutes: number, sep = ""): string {
  if (totalMinutes >= 1440) return `${Math.floor(totalMinutes / 1440)}d${sep}${Math.floor((totalMinutes % 1440) / 60)}h`;
  if (totalMinutes >= 60) return `${Math.floor(totalMinutes / 60)}h${sep}${totalMinutes % 60}m`;
  return `${totalMinutes}m`;
}

export function formatCompactCooldown(untilMs: number | undefined, nowMs = Date.now()): string {
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs) || untilMs <= nowMs) return "";
  const sec = Math.ceil((untilMs - nowMs) / 1000);
  return sec < 60 ? ` · ${sec}s` : ` · ${formatDurationMinutes(Math.ceil(sec / 60))}`;
}

export function resolveTuiOptions(rawOptions: unknown): AgyTuiOptions {
  const rawTui = isRecord(rawOptions) ? rawOptions.tui : undefined;
  const tui = isRecord(rawTui) ? rawTui : {};
  const enabled = rawTui !== false && tui.enabled !== false;
  return {
    enabled,
    commands: enabled && tui.commands !== false,
    quotaIndicator: !enabled ? false : typeof tui.quotaIndicator === "boolean" ? tui.quotaIndicator : "auto",
    sidebar: enabled && tui.sidebar !== false,
  };
}

type PluginInfo = Awaited<ReturnType<Plugin.Context["plugin"]["list"]>>["data"][number];
type PluginSource = PluginInfo["source"];
type PluginEntry = Pick<PluginInfo, "id" | "source"> & { readonly state?: PluginInfo["state"] };

function isPluginEntry(v: unknown): v is PluginEntry {
  if (!isRecord(v) || !isRecord(v.source)) return false;
  const s = v.source;
  return s.type === "builtin" || s.type === "sdk" || (s.type === "package" && typeof s.target === "string") || (s.type === "local" && typeof s.path === "string");
}

export function extractPluginList(plugins: unknown): PluginEntry[] {
  let cur: unknown = plugins;
  for (let i = 0; i < 3; i += 1) {
    if (Array.isArray(cur)) return cur.filter(isPluginEntry);
    if (!isRecord(cur)) return [];
    if (Array.isArray(cur.data)) return cur.data.filter(isPluginEntry);
    cur = cur.data;
  }
  return [];
}

export function hasOpencodeQuotaPlugin(plugins: unknown): boolean {
  return extractPluginList(plugins).some((plugin) => {
    if (isRecord(plugin.state) && plugin.state.status === "failed") return false;
    const src = plugin.source;
    const extra = src.type === "package" ? src.target : src.type === "local" ? src.path : "";
    return [plugin.id, extra].some((v) => typeof v === "string" && QUOTA_PLUGIN_PATTERN.test(v));
  });
}

export const shouldShowQuotaIndicator = (mode: "auto" | boolean, quotaPluginActive: boolean): boolean =>
  mode === "auto" ? !quotaPluginActive : mode;

export function formatBadgeReset(entry: QuotaEntryLike, roundedPct: number, nowMs: number): string {
  if (roundedPct >= 100) return "";
  const iso = optStr(entry.resetTimeIso);
  const resetMs = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(resetMs)) return "";
  const diffMin = Math.floor((resetMs - nowMs) / 60_000);
  return diffMin <= 0 ? " · now" : ` · ${formatDurationMinutes(diffMin)}`;
}

function selectModelEntries(entries: readonly QuotaEntryLike[], modelID?: string): readonly QuotaEntryLike[] {
  const id = (modelID ?? "").toLowerCase();
  const re = id.includes("claude") || id.includes("gpt") ? /claude|gpt/i : id.includes("gemini") || id.includes("orchestrator") ? /gemini/i : undefined;
  if (!re) return entries;
  const filtered = entries.filter((e) => re.test(`${e.label ?? ""} ${e.name ?? ""}`));
  return filtered.length > 0 ? filtered : entries;
}

export const quotaLevel = (pct: number): QuotaBadgeLevel => (pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok");

function buildBarCells(pct: number, cells: number): { filled: string; empty: string } {
  const n = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return { filled: "█".repeat(n), empty: "░".repeat(cells - n) };
}

export interface NormalizedQuotaEntry {
  readonly index: number;
  readonly key: string;
  readonly label: string;
  readonly pct: number;
  readonly remaining: number;
  readonly entry: QuotaEntryLike;
}

export function normalizeQuotaEntries(entries: readonly QuotaEntryLike[] | undefined): NormalizedQuotaEntry[] {
  if (!Array.isArray(entries)) return [];
  const out: NormalizedQuotaEntry[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining)) continue;
    const remaining = Math.min(100, Math.max(0, entry.percentRemaining));
    const label = (entry.label || entry.name || "Quota").trim() || "Quota";
    out.push({ index, key: `${entry.name || label}#${index}`, label, pct: Math.round(remaining), remaining, entry });
  }
  return out;
}

export function resolveActiveBlockForBadge(
  alertInput: { readonly block?: AgyBlockState; readonly alert?: string } | undefined,
  nowMs = Date.now(),
): { readonly kind: "tos_disabled" | "cooldown"; readonly untilMs?: number } | undefined {
  if (!alertInput) return undefined;
  const block = alertInput.block;
  if (block) {
    if (block.kind === "tos_disabled") return { kind: "tos_disabled" };
    if (block.kind === "cooldown") {
      return isBlockActive(block, nowMs)
        ? { kind: "cooldown", ...(block.untilMs !== undefined ? { untilMs: block.untilMs } : {}) }
        : undefined;
    }
  }
  const raw = typeof alertInput.alert === "string" ? normalizeSingleLine(alertInput.alert) : "";
  const severity = raw ? classifyAlertText(raw) : "other";
  return severity === "other" ? undefined : { kind: severity };
}

export function formatQuotaBadge(
  entries: readonly QuotaEntryLike[],
  modelID?: string,
  nowMs = Date.now(),
  alertInput?: { readonly block?: AgyBlockState; readonly alert?: string },
): QuotaBadgeView | undefined {
  const active = resolveActiveBlockForBadge(alertInput, nowMs);
  if (active?.kind === "tos_disabled") {
    return { prefix: "AGY", filled: "", empty: "", pctText: " disabled", resetText: "", level: "low" };
  }
  if (active?.kind === "cooldown") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " paused",
      resetText: formatCompactCooldown(active.untilMs, nowMs),
      level: "warn",
    };
  }
  let lowest: NormalizedQuotaEntry | undefined;
  for (const item of normalizeQuotaEntries(selectModelEntries(Array.isArray(entries) ? entries : [], modelID))) {
    if (!lowest || item.remaining < lowest.remaining) lowest = item;
  }
  if (!lowest) return undefined;
  return {
    prefix: "AGY ",
    ...buildBarCells(lowest.pct, 5),
    pctText: ` ${lowest.pct}%`,
    resetText: formatBadgeReset(lowest.entry, lowest.pct, nowMs),
    level: quotaLevel(lowest.pct),
  };
}

function formatResetCell(entry: QuotaEntryLike, roundedPct: number, nowMs: number, prefix = "resets in"): string {
  const iso = optStr(entry.resetTimeIso);
  if (iso) {
    const resetMs = Date.parse(iso);
    if (!Number.isFinite(resetMs)) return iso;
    const diffMin = Math.floor((resetMs - nowMs) / 60_000);
    return diffMin <= 0 ? "resetting" : `${prefix} ${formatDurationMinutes(diffMin, " ")}`;
  }
  return roundedPct >= 100 ? "full" : "";
}

export const formatDialogCloseTitle = (title: string): string =>
  title.trim() ? `Close ${title.trim().toLowerCase()}` : "Close dialog";

export function formatQuotaDialogMessage(
  entries: readonly QuotaEntryLike[],
  fallbackText?: string,
  nowMs = Date.now(),
): string {
  const rows = normalizeQuotaEntries(entries).map((item) => {
    const { filled, empty } = buildBarCells(item.pct, 10);
    return { label: item.label, bar: `${filled}${empty}`, pct: `${item.pct}%`, reset: formatResetCell(item.entry, item.pct, nowMs) };
  });
  if (rows.length === 0) return fallbackText?.trim() || "No Antigravity quota data available.";
  const width = Math.max(...rows.map((r) => r.label.length));
  return rows.map((r) => `${r.label.padEnd(width)}  ${r.bar}  ${r.pct.padStart(4)}${r.reset ? `  ${r.reset}` : ""}`).join("\n");
}

const truncateAlert = (line: string): string => (line.length > 160 ? `${line.slice(0, 159).trimEnd()}…` : line);

export function formatSidebarAlert(rawAlert?: string, block?: AgyBlockState, nowMs = Date.now()): QuotaSidebarAlert | undefined {
  if (block?.kind === "tos_disabled") {
    const line = normalizeSingleLine(
      block.message ?? rawAlert ?? "Antigravity access is disabled on this account for a Terms of Service violation.",
    );
    return line ? { level: "low", text: truncateAlert(line) } : undefined;
  }
  if (block?.kind === "cooldown") {
    if (!isBlockActive(block, nowMs)) return undefined;
    const line = normalizeSingleLine(block.message ?? rawAlert ?? "Antigravity cooldown active.");
    return line ? { level: "warn", text: truncateAlert(line) } : undefined;
  }
  if (typeof rawAlert !== "string") return undefined;
  const line = normalizeSingleLine(rawAlert);
  if (!line) return undefined;
  return { level: classifyAlertText(line) === "cooldown" ? "warn" : "low", text: truncateAlert(line) };
}

export function formatQuotaSidebar(
  entries: readonly QuotaEntryLike[],
  options?: { readonly alert?: string; readonly block?: AgyBlockState; readonly nowMs?: number },
): QuotaSidebarView | undefined {
  const nowMs = options?.nowMs ?? Date.now();
  const rows: QuotaSidebarRow[] = normalizeQuotaEntries(entries).map((item) => ({
    key: item.key,
    label: item.label,
    ...buildBarCells(item.pct, 24),
    pct: item.pct,
    pctText: `${item.pct}%`,
    resetText: formatResetCell(item.entry, item.pct, nowMs, "in"),
    level: quotaLevel(item.pct),
  }));
  const alert = formatSidebarAlert(options?.alert, options?.block, nowMs);
  if (rows.length === 0 && !alert) return undefined;
  return { title: "Antigravity Quota", rows, ...(alert ? { alert } : {}) };
}

export function formatRpcError(err: unknown): string {
  let msg = "";
  if (err instanceof Error && err.message.trim()) msg = err.message;
  else if (typeof err === "string") msg = err;
  else if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim()) msg = err.message;
    else if (isRecord(err.data) && typeof err.data.message === "string") msg = err.data.message;
  }
  return normalizeSingleLine(msg) || "Antigravity request failed.";
}

export function createQuotaSequenceGuard() {
  let seq = 0;
  return {
    next: () => ++seq,
    isLatest: (candidate: number) => candidate > 0 && candidate === seq,
    invalidate: () => { seq += 1; },
    current: () => seq,
  };
}

export interface ServerConnectedSource {
  readonly on: (type: "server.connected", handler: () => void) => (() => void) | void;
}
export interface RpcEventStreamSource {
  readonly on: (type: any, handler: (event: any) => void) => (() => void) | void;
}

export function subscribeServerReconnect(data: ServerConnectedSource | undefined, onReconnect: () => void): () => void {
  if (!data) return () => {};
  let active = true;
  const dispose = data.on("server.connected", () => { if (active) onReconnect(); });
  return () => {
    if (!active) return;
    active = false;
    if (typeof dispose === "function") dispose();
  };
}

interface AgyRpcEventHandlers {
  readonly onQuotaUpdated?: (payload: QuotaUpdatedEventPayload) => void;
  readonly onStateChanged?: (state: AgyBlockState) => void;
  readonly onSessionReset?: (payload: SessionResetEventPayload) => void;
  readonly onSettingsChanged?: (payload: AgySettingsChangedEvent) => void;
}

const RPC_EVENT_BINDINGS: ReadonlyArray<{ type: string; key: keyof AgyRpcEventHandlers; parse: (r: unknown) => unknown }> = [
  { type: AGY_RPC_EVENT_TYPES.quotaUpdated, key: "onQuotaUpdated", parse: (r) => parseQuotaUpdatedEventData(r) },
  { type: AGY_RPC_EVENT_TYPES.stateChanged, key: "onStateChanged", parse: (r) => parseBlockState(r) },
  { type: AGY_RPC_EVENT_TYPES.sessionReset, key: "onSessionReset", parse: (r) => parseSessionResetEvent(r) },
  { type: AGY_RPC_EVENT_TYPES.settingsChanged, key: "onSettingsChanged", parse: (r) => parseSettingsChangedEvent(r) },
];

export function subscribeAgyRpcEvents(data: RpcEventStreamSource | undefined, handlers: AgyRpcEventHandlers): () => void {
  if (!data) return () => {};
  let active = true;
  const cleanups: Array<() => void> = [];
  for (const b of RPC_EVENT_BINDINGS) {
    const handler = handlers[b.key] as ((payload: unknown) => void) | undefined;
    if (!handler) continue;
    const dispose = data.on(b.type, (evt: unknown) => {
      if (!active) return;
      const payload = b.parse(evt);
      if (payload !== undefined) handler(payload);
    });
    if (typeof dispose === "function") cleanups.push(dispose);
  }
  return () => {
    if (!active) return;
    active = false;
    for (const c of cleanups) { try { c(); } catch {} }
  };
}

export const AGY_PLUGIN_ID = "opencode-agy-client" as const;
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const QUOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export const AUTO_UPDATE_DELAY_MS = 1500;

export type PluginUpdateStatus = "idle" | "checking" | "updating";
export interface PluginUpdatePrefs {
  readonly autoCheck: boolean;
  readonly lastCheckedAt: number;
}
export type AgyPackageInstallInfo = {
  readonly kind: "package";
  readonly target: string;
  readonly version?: string;
  readonly outdated: boolean;
  readonly updating: boolean;
};
export type AgyPluginInstallInfo =
  | AgyPackageInstallInfo
  | { readonly kind: "local"; readonly path?: string }
  | { readonly kind: "other"; readonly sourceType?: string }
  | { readonly kind: "not_found" };

export function findAgyPluginInstall(plugins: unknown): AgyPluginInstallInfo {
  for (const item of extractPluginList(plugins)) {
    const s = item.source;
    const matches =
      item.id === AGY_PLUGIN_ID ||
      (s.type === "package" && /^opencode-agy-client(?:@|$)/i.test(s.target.trim())) ||
      (s.type === "local" && /(?:^|[\\/])opencode-agy-client$/i.test(s.path.trim().replace(/[\\/]+$/, "")));
    if (!matches) continue;
    if (s.type === "package" && s.target.trim()) {
      const version = optStr(s.version);
      return {
        kind: "package",
        target: s.target.trim(),
        ...(version ? { version } : {}),
        outdated: s.outdated === true,
        updating: s.updating === true,
      };
    }
    if (s.type === "local") {
      const p = optStr(s.path);
      return { kind: "local", ...(p ? { path: p } : {}) };
    }
    return { kind: "other", sourceType: s.type };
  }
  return { kind: "not_found" };
}

export function shouldRunAutoUpdateCheck(
  prefs: { readonly autoCheck?: boolean; readonly lastCheckedAt?: number } | undefined,
  nowMs = Date.now(),
  intervalMs = UPDATE_CHECK_INTERVAL_MS,
): boolean {
  if (prefs?.autoCheck === false) return false;
  const t = prefs?.lastCheckedAt;
  return !(typeof t === "number" && Number.isFinite(t) && t > 0 && nowMs - t < intervalMs);
}

export const formatUpdateAvailableMessage = (v?: string): string =>
  v ? `An update is available for ${AGY_PLUGIN_ID} (current: ${v}).` : `An update is available for ${AGY_PLUGIN_ID}.`;
export const formatUpToDateMessage = (v?: string): string =>
  v ? `${AGY_PLUGIN_ID} is up to date (${v}).` : `${AGY_PLUGIN_ID} is up to date.`;
export const formatLocalInstallMessage = (p?: string): string =>
  p
    ? `${AGY_PLUGIN_ID} is loaded from a local path (${p}); in-app updates apply only to package installs.`
    : `${AGY_PLUGIN_ID} is loaded from a local path; in-app updates apply only to package installs.`;

export interface AgyUpdateFlowAdapter {
  isAborted(): boolean;
  getStatus(): PluginUpdateStatus;
  setStatus(status: PluginUpdateStatus): void;
  setUpdateAvailable?(available: boolean): void;
  listPlugins(): Promise<unknown>;
  checkPlugin(target: string): Promise<unknown>;
  updatePlugin(target: string): Promise<unknown>;
  recordLastCheckedAt(nowMs: number): void | Promise<void>;
  showInfo(message: string): void;
  showAutoUpdateAvailable(version: string | undefined, install?: AgyPackageInstallInfo): void;
  confirmInstall(version: string | undefined): Promise<boolean>;
  showUpdating?(): (() => void) | void;
  showUpdated(): void;
  showError(message: string): void;
  describeUnavailableInstall?(install: Exclude<AgyPluginInstallInfo, AgyPackageInstallInfo>): string;
  readonly reportAutoCheckErrors?: boolean;
}

export async function runAgyUpdateFlow(adapter: AgyUpdateFlowAdapter, options: { readonly manual: boolean }): Promise<void> {
  if (adapter.isAborted()) return;
  const st = adapter.getStatus();
  if (st !== "idle") {
    if (options.manual) {
      adapter.showInfo(st === "updating" ? "An opencode-agy-client update is already installing." : "An update check is already in progress.");
    }
    return;
  }
  adapter.setStatus("checking");
  try {
    const install = findAgyPluginInstall(await adapter.listPlugins());
    if (adapter.isAborted()) return;
    if (install.kind !== "package") {
      adapter.setUpdateAvailable?.(false);
      if (options.manual) {
        adapter.showInfo(
          adapter.describeUnavailableInstall
            ? adapter.describeUnavailableInstall(install)
            : install.kind === "local"
              ? formatLocalInstallMessage(install.path)
              : "opencode-agy-client is not loaded as an npm package.",
        );
      }
      return;
    }
    const checked = findAgyPluginInstall(await adapter.checkPlugin(install.target));
    if (adapter.isAborted()) return;
    await adapter.recordLastCheckedAt(Date.now());
    if (adapter.isAborted()) return;
    const resolved = checked.kind === "package" ? checked : install;
    adapter.setUpdateAvailable?.(resolved.outdated);
    if (!resolved.outdated) {
      if (options.manual) adapter.showInfo(formatUpToDateMessage(resolved.version));
      return;
    }
    if (!options.manual) {
      adapter.showAutoUpdateAvailable(resolved.version, resolved);
      return;
    }
    if (!(await adapter.confirmInstall(resolved.version)) || adapter.isAborted()) return;
    adapter.setStatus("updating");
    const stopUpdating = adapter.showUpdating?.();
    try {
      await adapter.updatePlugin(resolved.target);
    } finally {
      if (typeof stopUpdating === "function") stopUpdating();
    }
    if (adapter.isAborted()) return;
    adapter.setUpdateAvailable?.(false);
    adapter.showUpdated();
  } catch (err) {
    if (!adapter.isAborted() && (options.manual || adapter.reportAutoCheckErrors === true)) adapter.showError(formatRpcError(err));
  } finally {
    adapter.setStatus("idle");
  }
}

export function scheduleAutoUpdateCheck(
  check: { readonly shouldCheck: () => boolean; readonly run: () => void; readonly isDisposed?: () => boolean },
  options?: { readonly schedule?: (task: () => void, delayMs: number) => () => void; readonly delayMs?: number },
): () => void {
  const delayMs = options?.delayMs ?? AUTO_UPDATE_DELAY_MS;
  const run = () => {
    if (check.isDisposed?.() !== true && check.shouldCheck()) check.run();
  };
  if (options?.schedule) return options.schedule(run, delayMs);
  const timer = setTimeout(run, delayMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}

const QUOTA_INDICATOR_OPTIONS: readonly AgyQuotaIndicatorSetting[] = ["auto", true, false];
export const AUTH_METHOD_OPTIONS: readonly AgyAuthMethodSetting[] = [
  "",
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
];

export type AgyMcpListKind = "codeModeAllow" | "codeModeDeny" | "mcpForwardAllow" | "mcpForwardDeny";
export type SettingsRowId =
  | "tui.quotaIndicator"
  | "tui.sidebar"
  | "tui.commands"
  | "gui.quotaPill"
  | "gui.commands"
  | "updates.autoCheck"
  | "updates.checkNow"
  | "codeMode.enabled"
  | "skills"
  | "worktrees"
  | "quotaBridge.enabled"
  | "quotaBridge.port"
  | "authMethod"
  | "quotaBridge.token"
  | "quotaBridge.token.clear"
  | "codeMode.mcpAllow"
  | "codeMode.mcpDeny"
  | "mcpForward.enabled"
  | "mcpForward.allow"
  | "mcpForward.deny"
  | "reset.all";

export type SettingsMenuItem =
  | { readonly kind: "section"; readonly title: string; readonly note?: string }
  | {
      readonly kind: "row";
      readonly id: SettingsRowId;
      readonly label: string;
      readonly value: string;
      readonly description: string;
      readonly overridden?: boolean;
      readonly disabled?: boolean;
      readonly danger?: boolean;
      readonly cycleable?: boolean;
      readonly submenu?: boolean;
    };

export interface McpServerPickerItem {
  readonly name: string;
  readonly selected: boolean;
  readonly stale: boolean;
  readonly eligible: boolean;
  readonly type: string;
  readonly status: string;
  readonly detail: string;
}

const SETTINGS_ERROR_CODES = new Set<AgySettingsErrorCode>([
  "token_env_locked",
  "invalid_token",
  "port_env_locked",
  "invalid_port",
  "invalid_auth_method",
  "invalid_input",
  "storage_failed",
]);

function parseEffectiveSettings(raw: unknown): AgyEffectiveSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const g = (k: string) => (isRecord(raw[k]) ? raw[k] : {});
  const tui = g("tui"), gui = g("gui"), upd = g("updates"), cm = g("codeMode"), qb = g("quotaBridge"), mf = g("mcpForward");
  return {
    tui: { quotaIndicator: (tui.quotaIndicator ?? "auto") as AgyQuotaIndicatorSetting, sidebar: tui.sidebar !== false, commands: tui.commands !== false },
    gui: { quotaPill: gui.quotaPill !== false, commands: gui.commands !== false },
    updates: { autoCheck: upd.autoCheck !== false },
    codeMode: { enabled: cm.enabled !== false, mcpAllow: strArr(cm.mcpAllow), mcpDeny: strArr(cm.mcpDeny) },
    skills: raw.skills !== false,
    worktrees: raw.worktrees !== false,
    quotaBridge: { enabled: qb.enabled !== false, port: typeof qb.port === "number" ? qb.port : 0 },
    authMethod: (raw.authMethod ?? "") as AgyAuthMethodSetting,
    mcpForward: { enabled: mf.enabled !== false, allow: strArr(mf.allow), deny: strArr(mf.deny) },
  };
}

export function parseSettingsSnapshot(raw: unknown): AgySettingsSnapshot | undefined {
  const payload = unwrapData(raw, "effective");
  const effective = payload ? parseEffectiveSettings(payload.effective) : undefined;
  if (!payload || !effective) return undefined;
  const tRaw = isRecord(payload.quotaBridgeToken) ? payload.quotaBridgeToken : {};
  const pRaw = isRecord(payload.quotaBridgePort) ? payload.quotaBridgePort : {};
  const masked = optStr(tRaw.masked);
  const legacy = optStr(payload.legacyOptionsNotice);
  return {
    effective,
    overrides: isRecord(payload.overrides) ? (payload.overrides as unknown as AgySettingsOverrides) : {},
    quotaBridgeToken: {
      configured: tRaw.configured === true,
      source: (tRaw.source ?? "none") as AgyQuotaBridgeTokenSource,
      readOnly: tRaw.readOnly === true,
      ...(masked ? { masked } : {}),
    },
    quotaBridgePort: {
      port: typeof pRaw.port === "number" ? pRaw.port : 0,
      source: (pRaw.source ?? "default") as AgyQuotaBridgePortSource,
      readOnly: pRaw.readOnly === true,
    },
    ...(legacy ? { legacyOptionsNotice: legacy } : {}),
    availableMcpServers: Array.isArray(payload.availableMcpServers)
      ? (payload.availableMcpServers.filter((x) => isRecord(x) && optStr(x.name)) as AgyAvailableMcpServer[])
      : [],
    updatedAt: typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now(),
  };
}

export function parseSettingsChangedEvent(raw: unknown): AgySettingsChangedEvent | undefined {
  const payload = unwrapData(raw, "effective");
  const snapshot = payload ? parseSettingsSnapshot(payload) : undefined;
  if (!payload || !snapshot) return undefined;
  return { ...snapshot, requiresRefresh: payload.requiresRefresh === true, changedKeys: strArr(payload.changedKeys) };
}

export const isSettingsCommandReachable = (o: Pick<AgyTuiOptions, "enabled">): boolean => o.enabled;
export const areUtilityCommandsEnabled = (o: Pick<AgyTuiOptions, "enabled" | "commands">): boolean => o.enabled && o.commands;
export const applySettingsToTuiOptions = (cur: AgyTuiOptions, tui: AgyTuiSettings): AgyTuiOptions =>
  cur.enabled ? { enabled: true, commands: tui.commands, quotaIndicator: tui.quotaIndicator, sidebar: tui.sidebar } : { enabled: false, commands: false, quotaIndicator: false, sidebar: false };

const cycleIn = <T>(arr: readonly T[], current: T, dir: 1 | -1): T => {
  const i = arr.indexOf(current);
  return arr[((i >= 0 ? i : 0) + dir + arr.length) % arr.length]!;
};
export const cycleQuotaIndicator = (cur: AgyQuotaIndicatorSetting, dir: 1 | -1 = 1) => cycleIn(QUOTA_INDICATOR_OPTIONS, cur, dir);
export const cycleAuthMethod = (cur: AgyAuthMethodSetting, dir: 1 | -1 = 1) => cycleIn(AUTH_METHOD_OPTIONS, cur, dir);
export const formatQuotaIndicatorLabel = (v: AgyQuotaIndicatorSetting) => (v === "auto" ? "Auto" : v ? "On" : "Off");
export const formatAuthMethodLabel = (v: AgyAuthMethodSetting) => (v === "" ? "Auto (default)" : v);
export const formatBooleanLabel = (v: boolean) => (v ? "On" : "Off");

export const formatMcpListSummary = (names: readonly string[]): string =>
  names.length === 0 ? "None" : names.length <= 2 ? names.join(", ") : `${names.length} selected (${names.slice(0, 2).join(", ")}, …)`;

export interface McpServerRowEntry {
  readonly name: string;
  readonly available: boolean;
  readonly eligible: boolean;
  readonly allow: boolean;
  readonly deny: boolean;
  readonly server?: AgyAvailableMcpServer;
}

export function buildMcpServerRowEntries(
  availableServers: readonly AgyAvailableMcpServer[],
  allow: readonly string[],
  deny: readonly string[],
  scope: "codeMode" | "mcpForward",
): McpServerRowEntry[] {
  const allowSet = new Set(allow), denySet = new Set(deny), seen = new Set<string>();
  const entries: McpServerRowEntry[] = [];
  for (const s of availableServers) {
    const name = s.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    entries.push({
      name,
      available: true,
      eligible: scope === "codeMode" ? s.codeModeEligible : s.forwardEligible,
      allow: allowSet.has(name),
      deny: denySet.has(name),
      server: s,
    });
  }
  for (const name of new Set([...allow, ...deny])) {
    if (!name.trim() || seen.has(name)) continue;
    seen.add(name);
    entries.push({ name, available: false, eligible: false, allow: allowSet.has(name), deny: denySet.has(name) });
  }
  return entries;
}

export function buildMcpServerPickerItems(
  availableServers: readonly AgyAvailableMcpServer[],
  configuredNames: readonly string[],
  mode: "codeMode" | "mcpForward",
): McpServerPickerItem[] {
  return buildMcpServerRowEntries(availableServers, configuredNames, [], mode).map((e) =>
    !e.available || !e.server
      ? { name: e.name, selected: true, stale: true, eligible: false, type: "unknown", status: "unknown", detail: "not currently configured (select to remove)" }
      : {
          name: e.name,
          selected: e.allow,
          stale: false,
          eligible: e.eligible,
          type: e.server.type,
          status: e.server.status,
          detail: [
            e.server.type,
            e.server.status,
            ...(e.eligible ? [] : [mode === "codeMode" ? "not available in Code Mode" : "not available for forwarding"]),
          ].join(" · "),
        },
  );
}

export function toggleMcpServerInList(currentList: readonly string[], serverName: string): string[] {
  const trimmed = serverName.trim();
  if (!trimmed) return [...currentList];
  return currentList.includes(trimmed) ? currentList.filter((x) => x !== trimmed) : [...currentList, trimmed];
}

export type QuotaBridgeSecretState =
  | { readonly kind: "env"; readonly masked: string }
  | { readonly kind: "stored"; readonly masked: string }
  | { readonly kind: "auto" };

export function resolveQuotaBridgeTokenState(info: AgyQuotaBridgeTokenInfo): QuotaBridgeSecretState {
  const masked = info.masked || "••••••••";
  return info.readOnly ? { kind: "env", masked } : info.source === "storage" ? { kind: "stored", masked } : { kind: "auto" };
}

export type QuotaBridgePortState = "env" | "stored" | "auto";
export const resolveQuotaBridgePortState = (info: AgyQuotaBridgePortInfo): QuotaBridgePortState =>
  info.readOnly ? "env" : info.source === "storage" ? "stored" : "auto";

export function formatQuotaBridgeTokenStatus(info: AgyQuotaBridgeTokenInfo) {
  const state = resolveQuotaBridgeTokenState(info);
  if (state.kind === "env") {
    return {
      valueText: `${state.masked} (read-only)`,
      description: "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN). Unset the environment variable to manage the token here.",
      canEdit: false,
      canClear: false,
    };
  }
  if (state.kind === "stored") {
    return {
      valueText: `${state.masked} (saved)`,
      description: `Saved token. Press Enter to replace it (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters) or clear it below.`,
      canEdit: true,
      canClear: true,
    };
  }
  return {
    valueText: "Auto (per-session)",
    description: `Using a temporary per-session token. Press Enter to set a fixed token (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters).`,
    canEdit: true,
    canClear: false,
  };
}

export function formatQuotaBridgePortStatus(info: AgyQuotaBridgePortInfo) {
  const st = resolveQuotaBridgePortState(info);
  if (st === "env") {
    return {
      valueText: `${info.port} (read-only)`,
      description: "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT). Unset the environment variable to manage the port here.",
      canEdit: false,
    };
  }
  return st === "stored"
    ? { valueText: `${info.port} (saved)`, description: "Saved port. Press Enter to change it (1 to 65535) or clear it to Auto.", canEdit: true }
    : { valueText: "Auto (OS-assigned)", description: "Using an automatic localhost port. Press Enter to set a fixed port (1 to 65535).", canEdit: true };
}

export function validateQuotaBridgePortInput(
  raw: string,
): { readonly ok: true; readonly port: number | null } | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "0") return { ok: true, port: null };
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535
    ? { ok: true, port: parsed }
    : { ok: false, message: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto)." };
}

export function validateQuotaBridgeTokenInput(
  raw: string,
): { readonly ok: true; readonly token: string } | { readonly ok: false; readonly message: string } {
  if (raw !== raw.trim()) return { ok: false, message: "Quota Bridge token must not contain leading or trailing whitespace." };
  return raw.length >= QUOTA_BRIDGE_TOKEN_MIN_LENGTH
    ? { ok: true, token: raw }
    : { ok: false, message: `Quota Bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.` };
}

export function extractSettingsErrorCode(err: unknown): AgySettingsErrorCode | undefined {
  if (!isRecord(err)) return undefined;
  const code = isRecord(err.data) ? err.data.code : err.code;
  return typeof code === "string" && SETTINGS_ERROR_CODES.has(code as AgySettingsErrorCode) ? (code as AgySettingsErrorCode) : undefined;
}

const SETTINGS_ERROR_FALLBACKS: Partial<Record<AgySettingsErrorCode, string>> = {
  token_env_locked: "Quota bridge token is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN).",
  invalid_token: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`,
  port_env_locked: "Quota bridge port is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT).",
  invalid_port: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).",
  invalid_auth_method: "Invalid authentication method.",
};

export function formatSettingsError(err: unknown): string {
  const code = extractSettingsErrorCode(err);
  const rawDataMsg = isRecord(err) && isRecord(err.data) && typeof err.data.message === "string" ? normalizeSingleLine(err.data.message) : "";
  const rawErrMsg =
    err instanceof Error && err.message.trim()
      ? normalizeSingleLine(err.message)
      : isRecord(err) && typeof err.message === "string" && err.message.trim()
        ? normalizeSingleLine(err.message)
        : "";
  if (!rawDataMsg && !rawErrMsg && code && SETTINGS_ERROR_FALLBACKS[code]) return SETTINGS_ERROR_FALLBACKS[code]!;
  const message = rawDataMsg || formatRpcError(err);
  if (code === "token_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_TOKEN/i.test(message)) return `${message} (OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)`;
  if (code === "port_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_PORT/i.test(message)) return `${message} (OPENCODE_AGY_QUOTA_BRIDGE_PORT)`;
  return message;
}

export function countSettingsOverrides(overrides: AgySettingsOverrides | undefined): number {
  if (!overrides) return 0;
  let count = 0;
  for (const v of Object.values(overrides)) {
    if (v === undefined) continue;
    if (isRecord(v)) {
      for (const [k, fv] of Object.entries(v)) {
        if (fv !== undefined && (k !== "hasTokenOverride" || fv === true)) count += 1;
      }
    } else {
      count += 1;
    }
  }
  return count;
}

export const hasAnySettingsOverride = (overrides: AgySettingsOverrides | undefined): boolean =>
  countSettingsOverrides(overrides) > 0;

// --- Shared Declarative Settings Table (TUI + Electron + Rune) ---

export type GuiSectionKey = "desktop-tui" | "updates" | "bridges" | "mcp-forward" | "quota-bridge";
export type TuiQuotaIndicatorSelectValue = "auto" | "true" | "false";

export const quotaIndicatorToSelectValue = (v: AgyQuotaIndicatorSetting): TuiQuotaIndicatorSelectValue =>
  v === true ? "true" : v === false ? "false" : "auto";
export const selectValueToQuotaIndicator = (v: string): AgyQuotaIndicatorSetting =>
  v === "true" ? true : v === "false" ? false : "auto";

export const TUI_QUOTA_INDICATOR_SELECT_OPTIONS: ReadonlyArray<{ readonly value: TuiQuotaIndicatorSelectValue; readonly label: string }> = [
  { value: "auto", label: "Auto (hide when opencode-quota is active)" },
  { value: "true", label: "Always show" },
  { value: "false", label: "Hidden" },
];

export const AUTH_METHOD_SELECT_OPTIONS: ReadonlyArray<{ readonly value: AgyAuthMethodSetting; readonly label: string }> = [
  { value: "", label: "Default (auto)" },
  { value: "oauth-personal", label: "OAuth Personal (oauth-personal)" },
  { value: "oauth-business", label: "OAuth Business (oauth-business)" },
  { value: "gemini-api-key", label: "Gemini API Key (gemini-api-key)" },
  { value: "agent-platform", label: "Agent Platform (agent-platform)" },
];

export interface AgySettingsControlSpec {
  readonly section: GuiSectionKey;
  readonly rowId: SettingsRowId;
  readonly id: string;
  readonly title: string;
  readonly tuiLabel: string;
  readonly description: string;
  readonly tuiDesc?: string;
  readonly searchDesc?: string;
  readonly keywords: string;
  readonly kind: "switch" | "select";
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly read: (e: AgyEffectiveSettings) => any;
  readonly readSelect?: (e: AgyEffectiveSettings) => string;
  readonly overridden: (o: AgySettingsOverrides) => boolean;
  readonly patch: (next: any) => AgyUpdateSettingsInput;
  readonly patchSelect?: (value: string) => AgyUpdateSettingsInput;
  readonly formatTuiValue?: (e: AgyEffectiveSettings) => string;
  readonly cycle?: (e: AgyEffectiveSettings, dir: 1 | -1) => AgyUpdateSettingsInput;
  readonly toastMessage?: (next: boolean) => string;
}

export const AGY_SETTINGS_CONTROL_ROWS: readonly AgySettingsControlSpec[] = [
  {
    section: "desktop-tui",
    rowId: "gui.quotaPill",
    id: "agy-gui-quota-pill",
    title: "Desktop quota pill",
    tuiLabel: "Composer quota pill",
    description: "Show the Antigravity quota and status pill above the composer in OpenCode Desktop.",
    tuiDesc: "Show the Antigravity quota pill in the OpenCode Desktop composer.",
    keywords: "antigravity agy gui desktop quota pill composer badge",
    kind: "switch",
    read: (e) => e.gui.quotaPill,
    overridden: (o) => o.gui?.quotaPill !== undefined,
    patch: (next) => ({ gui: { quotaPill: next } }),
  },
  {
    section: "desktop-tui",
    rowId: "gui.commands",
    id: "agy-gui-commands",
    title: "Desktop command palette actions",
    tuiLabel: "Desktop palette actions",
    description: "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette.",
    tuiDesc: "Register Antigravity actions in the OpenCode Desktop command palette.",
    keywords: "antigravity agy gui desktop commands palette",
    kind: "switch",
    read: (e) => e.gui.commands,
    overridden: (o) => o.gui?.commands !== undefined,
    patch: (next) => ({ gui: { commands: next } }),
  },
  {
    section: "desktop-tui",
    rowId: "tui.quotaIndicator",
    id: "agy-tui-quota-indicator",
    title: "TUI quota badge",
    tuiLabel: "Quota indicator",
    description: "Show the Antigravity quota badge in the TUI prompt footer (Auto hides when opencode-quota is active).",
    tuiDesc: "Prompt footer quota badge: Auto hides when opencode-quota is active, On always shows, Off hides.",
    searchDesc: "Control the Antigravity quota badge in the TUI prompt footer",
    keywords: "antigravity agy tui quota indicator footer badge auto",
    kind: "select",
    options: TUI_QUOTA_INDICATOR_SELECT_OPTIONS,
    read: (e) => e.tui.quotaIndicator,
    readSelect: (e) => quotaIndicatorToSelectValue(e.tui.quotaIndicator),
    overridden: (o) => o.tui?.quotaIndicator !== undefined,
    patch: (next) => ({ tui: { quotaIndicator: next } }),
    patchSelect: (v) => ({ tui: { quotaIndicator: selectValueToQuotaIndicator(v) } }),
    formatTuiValue: (e) => formatQuotaIndicatorLabel(e.tui.quotaIndicator),
    cycle: (e, dir) => ({ tui: { quotaIndicator: cycleQuotaIndicator(e.tui.quotaIndicator, dir) } }),
  },
  {
    section: "desktop-tui",
    rowId: "tui.sidebar",
    id: "agy-tui-sidebar",
    title: "TUI sidebar quota panel",
    tuiLabel: "Sidebar quota panel",
    description: "Show Antigravity quota groups and alerts in the TUI sidebar.",
    keywords: "antigravity agy tui sidebar quota panel",
    kind: "switch",
    read: (e) => e.tui.sidebar,
    overridden: (o) => o.tui?.sidebar !== undefined,
    patch: (next) => ({ tui: { sidebar: next } }),
  },
  {
    section: "desktop-tui",
    rowId: "tui.commands",
    id: "agy-tui-commands",
    title: "TUI command palette actions",
    tuiLabel: "Command palette actions",
    description: "Register Antigravity commands in the TUI command palette.",
    tuiDesc: "Show status, quota, refresh, and update commands in the palette. Settings stays reachable.",
    keywords: "antigravity agy tui commands palette",
    kind: "switch",
    read: (e) => e.tui.commands,
    overridden: (o) => o.tui?.commands !== undefined,
    patch: (next) => ({ tui: { commands: next } }),
  },
  {
    section: "updates",
    rowId: "updates.autoCheck",
    id: "agy-updates-auto-check",
    title: "Automatic update checks",
    tuiLabel: "Automatic update checks",
    description: "Check for opencode-agy-client npm package updates every 24 hours.",
    tuiDesc: "Check for new npm versions of opencode-agy-client every 24 hours.",
    keywords: "antigravity agy updates auto check 24h npm",
    kind: "switch",
    read: (e) => e.updates.autoCheck,
    overridden: (o) => o.updates?.autoCheck !== undefined,
    patch: (next) => ({ updates: { autoCheck: next } }),
  },
  {
    section: "bridges",
    rowId: "codeMode.enabled",
    id: "agy-bridge-code-mode",
    title: "Code Mode bridge",
    tuiLabel: "Read-only Code Mode",
    description: "Expose the read-only Code Mode MCP server (code) to Antigravity sessions.",
    tuiDesc: "Expose the isolated read-only Code Mode MCP server to Antigravity sessions.",
    searchDesc: "Expose the read-only Code Mode MCP server to Antigravity sessions",
    keywords: "antigravity agy bridge codemode code mode mcp",
    kind: "switch",
    read: (e) => e.codeMode.enabled,
    overridden: (o) => o.codeMode?.enabled !== undefined,
    patch: (next) => ({ codeMode: { enabled: next } }),
  },
  {
    section: "bridges",
    rowId: "skills",
    id: "agy-bridge-skills",
    title: "Skills bridge",
    tuiLabel: "OpenCode skills bridge",
    description: "Expose the read-only opencode-skill MCP server for OpenCode skills.",
    tuiDesc: "Expose read-only opencode-skill tools so Antigravity can load OpenCode skills.",
    keywords: "antigravity agy bridge skills opencode-skill mcp",
    kind: "switch",
    read: (e) => e.skills,
    overridden: (o) => o.skills !== undefined,
    patch: (next) => ({ skills: next }),
  },
  {
    section: "bridges",
    rowId: "worktrees",
    id: "agy-bridge-worktrees",
    title: "Worktrees bridge",
    tuiLabel: "OpenCode worktrees bridge",
    description: "Expose the opencode-worktree MCP server for git worktree management.",
    tuiDesc: "Expose opencode-worktree tools for listing, creating, and moving session worktrees.",
    keywords: "antigravity agy bridge worktrees git opencode-worktree mcp",
    kind: "switch",
    read: (e) => e.worktrees,
    overridden: (o) => o.worktrees !== undefined,
    patch: (next) => ({ worktrees: next }),
  },
  {
    section: "bridges",
    rowId: "authMethod",
    id: "agy-bridge-auth-method",
    title: "Fallback authentication method",
    tuiLabel: "Fallback auth method",
    description: "Authentication method passed to agy acp when no explicit account login is configured.",
    tuiDesc: "Fallback ACP auth method when no explicit provider credential is set.",
    keywords: "antigravity agy auth authentication oauth gemini-api-key agent-platform",
    kind: "select",
    options: AUTH_METHOD_SELECT_OPTIONS,
    read: (e) => e.authMethod,
    readSelect: (e) => e.authMethod,
    overridden: (o) => o.authMethod !== undefined,
    patch: (next) => ({ authMethod: next }),
    patchSelect: (v) => ({ authMethod: v as AgyAuthMethodSetting }),
    formatTuiValue: (e) => formatAuthMethodLabel(e.authMethod),
    cycle: (e, dir) => ({ authMethod: cycleAuthMethod(e.authMethod, dir) }),
  },
  {
    section: "mcp-forward",
    rowId: "mcpForward.enabled",
    id: "agy-mcp-forward-enabled",
    title: "Enable MCP forwarding",
    tuiLabel: "MCP forwarding to ACP",
    description: "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions.",
    tuiDesc: "Forward allowlisted OpenCode MCP servers directly to agy acp sessions.",
    keywords: "antigravity agy mcpForward mcp forwarding allow deny acp",
    kind: "switch",
    read: (e) => e.mcpForward.enabled,
    overridden: (o) => o.mcpForward?.enabled !== undefined,
    patch: (next) => ({ mcpForward: { enabled: next } }),
  },
  {
    section: "quota-bridge",
    rowId: "quotaBridge.enabled",
    id: "agy-quota-bridge-enabled",
    title: "Enable local quota bridge",
    tuiLabel: "Quota HTTP bridge",
    description: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota.",
    tuiDesc: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota (applies immediately).",
    keywords: "antigravity agy quotaBridge quota bridge http opencode-quota",
    kind: "switch",
    read: (e) => e.quotaBridge.enabled,
    overridden: (o) => o.quotaBridge?.enabled !== undefined,
    patch: (next) => ({ quotaBridge: { enabled: next } }),
    toastMessage: (next) => (next ? "Local quota bridge enabled." : "Local quota bridge disabled."),
  },
];

export const AGY_CONTROL_BY_ROW_ID = new Map<SettingsRowId, AgySettingsControlSpec>(
  AGY_SETTINGS_CONTROL_ROWS.map((c) => [c.rowId, c]),
);

export function buildSettingsMenuRows(snapshot: AgySettingsSnapshot): SettingsMenuItem[] {
  const { effective: eff, overrides } = snapshot;
  const tokenView = formatQuotaBridgeTokenStatus(snapshot.quotaBridgeToken);
  const portView = formatQuotaBridgePortStatus(snapshot.quotaBridgePort);
  const hasOverrides = hasAnySettingsOverride(overrides);
  const ctrl = (id: SettingsRowId): SettingsMenuItem => {
    const spec = AGY_CONTROL_BY_ROW_ID.get(id)!;
    return {
      kind: "row",
      id,
      label: spec.tuiLabel,
      value: spec.formatTuiValue ? spec.formatTuiValue(eff) : formatBooleanLabel(Boolean(spec.read(eff))),
      description: spec.tuiDesc ?? spec.description,
      overridden: spec.overridden(overrides),
      ...(spec.cycle ? { cycleable: true } : {}),
    };
  };
  const row = (
    id: SettingsRowId,
    label: string,
    value: string,
    description: string,
    extra: Partial<Extract<SettingsMenuItem, { kind: "row" }>> = {},
  ): SettingsMenuItem => ({ kind: "row", id, label, value, description, ...extra });

  return [
    { kind: "section", title: "TUI", note: "Applies immediately" },
    ctrl("tui.quotaIndicator"),
    ctrl("tui.sidebar"),
    ctrl("tui.commands"),
    { kind: "section", title: "Desktop GUI", note: "Applies immediately in OpenCode Desktop" },
    ctrl("gui.quotaPill"),
    ctrl("gui.commands"),
    { kind: "section", title: "Updates" },
    ctrl("updates.autoCheck"),
    row("updates.checkNow", "Check for updates now", "Run ▸", "Manually check npm for a newer version of opencode-agy-client."),
    { kind: "section", title: "Bridge & Auth", note: "New ACP sessions (run /agy-refresh for active)" },
    ctrl("codeMode.enabled"),
    ctrl("skills"),
    ctrl("worktrees"),
    ctrl("authMethod"),
    ctrl("quotaBridge.enabled"),
    row("quotaBridge.port", "Quota Bridge port", portView.valueText, portView.description, {
      overridden: overrides.quotaBridge?.port !== undefined,
      disabled: !portView.canEdit,
    }),
    row("quotaBridge.token", "Quota Bridge token", tokenView.valueText, tokenView.description, {
      overridden: overrides.quotaBridge?.hasTokenOverride === true,
      disabled: !tokenView.canEdit,
    }),
    ...(tokenView.canClear
      ? [row("quotaBridge.token.clear", "Clear saved quota bridge token", "Clear", "Remove the saved token and use a temporary per-session token.", { danger: true })]
      : []),
    { kind: "section", title: "MCP Servers", note: "New ACP sessions (run /agy-refresh for active)" },
    row("codeMode.mcpAllow", "Code Mode: Allowed MCP servers", `${formatMcpListSummary(eff.codeMode.mcpAllow)} ▸`, "Pick OpenCode MCP servers whose read-only tools are proxied into Code Mode.", { overridden: overrides.codeMode?.mcpAllow !== undefined, submenu: true }),
    row("codeMode.mcpDeny", "Code Mode: Denied MCP servers", `${formatMcpListSummary(eff.codeMode.mcpDeny)} ▸`, "Exclude specific MCP servers from Code Mode proxying.", { overridden: overrides.codeMode?.mcpDeny !== undefined, submenu: true }),
    ctrl("mcpForward.enabled"),
    row("mcpForward.allow", "MCP Forward: Allowed servers", `${formatMcpListSummary(eff.mcpForward.allow)} ▸`, "Pick OpenCode MCP servers to forward directly to Antigravity ACP sessions.", { overridden: overrides.mcpForward?.allow !== undefined, submenu: true }),
    row("mcpForward.deny", "MCP Forward: Denied servers", `${formatMcpListSummary(eff.mcpForward.deny)} ▸`, "Exclude specific MCP servers from ACP forwarding.", { overridden: overrides.mcpForward?.deny !== undefined, submenu: true }),
    { kind: "section", title: "Reset" },
    row("reset.all", "Reset all settings", hasOverrides ? "Reset" : "No saved settings", "Reset all saved settings back to built-in defaults.", { danger: hasOverrides }),
  ];
}

export function filterSettingsMenuItems(items: readonly SettingsMenuItem[], query: string): readonly SettingsMenuItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const out: SettingsMenuItem[] = [];
  let section: SettingsMenuItem | undefined;
  let emitted = false;
  for (const item of items) {
    if (item.kind === "section") {
      section = item;
      emitted = false;
      continue;
    }
    if (!`${item.id} ${item.label} ${item.value} ${item.description}`.toLowerCase().includes(needle)) continue;
    if (section && !emitted) {
      out.push(section);
      emitted = true;
    }
    out.push(item);
  }
  return out;
}

export type AgyCommandSection = "session" | "model" | "general";
export interface AgyCommandDescriptor {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly keywords: string;
  readonly group: string;
  readonly section: AgyCommandSection;
}

export const AGY_COMMAND_DESCRIPTORS: readonly AgyCommandDescriptor[] = [
  { id: "status", title: "Antigravity: Show status", description: "Show Antigravity ACP bridge and session status", keywords: "antigravity agy acp status", group: "Antigravity", section: "session" },
  { id: "status.verbose", title: "Antigravity: Show verbose status", description: "Show detailed Antigravity ACP diagnostics and session state", keywords: "antigravity agy acp status verbose diagnostics", group: "Antigravity", section: "session" },
  { id: "quota", title: "Antigravity: Show quota", description: "Fetch and display remaining Antigravity model quota", keywords: "antigravity agy quota usage limits", group: "Antigravity", section: "model" },
  { id: "refresh", title: "Antigravity: Refresh ACP session", description: "Drop the active Antigravity ACP process while preserving OpenCode chat history", keywords: "antigravity agy acp refresh reset restart", group: "Antigravity", section: "session" },
  { id: "update.check", title: "Antigravity: Check for updates", description: "Check for opencode-agy-client updates and install if available", keywords: "antigravity agy update upgrade version check", group: "Antigravity", section: "general" },
  { id: "update.auto", title: "Antigravity: Toggle automatic update checks", description: "Toggle automatic 24-hour update checks for opencode-agy-client", keywords: "antigravity agy update auto check toggle", group: "Antigravity", section: "general" },
];

export const AUTO_UPDATE_COMMAND_TITLES = {
  on: "Antigravity: Automatic update checks (On)",
  off: "Antigravity: Automatic update checks (Off)",
} as const;

export const findAgyCommandDescriptor = (id: string) => AGY_COMMAND_DESCRIPTORS.find((d) => d.id === id);

export function moveSelectableIndex(items: readonly SettingsMenuItem[], currentIndex: number, delta: number): number {
  const idx = items.flatMap((it, i) => (it.kind === "row" ? [i] : []));
  if (idx.length === 0) return -1;
  const pos = idx.indexOf(currentIndex);
  if (pos === -1) return delta >= 0 ? idx[0]! : idx[idx.length - 1]!;
  return idx[Math.max(0, Math.min(idx.length - 1, pos + delta))]!;
}

/**
 * Pure helpers behind the optional `./tui` plugin entry (and shared with `./gui-experimental`).
 *
 * Everything here is plain TypeScript so `tsc --noEmit` covers the UI logic and
 * `src/tui.tsx` stays a thin JSX shell.
 */

import {
  AGY_RPC_EVENT_TYPES,
  type AgyAuthMethodSetting,
  type AgyAvailableMcpServer,
  type AgyAvailableMcpServerStatus,
  type AgyAvailableMcpServerType,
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
} from "./rpc.js";

export type { AgyBlockState };

export interface AgyTuiOptions {
  readonly enabled: boolean;
  readonly commands: boolean;
  readonly quotaIndicator: "auto" | boolean;
  readonly sidebar: boolean;
}

export type QuotaBadgeLevel = "ok" | "warn" | "low";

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

interface QuotaBadgeAlertInput {
  readonly block?: AgyBlockState;
  readonly alert?: string;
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

const QUOTA_PLUGIN_PATTERN = /opencode-quota/i;
const TOS_DISABLED_PATTERN = /terms of service|account disabled|\btos\b|violation/i;
const COOLDOWN_PAUSE_PATTERN = /cooldown|paused|rate.?limit|429|resource_exhausted/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeSingleLine(text: string): string {
  return text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
}

function isBlockKind(value: unknown): value is AgyBlockKind {
  return value === "cooldown" || value === "tos_disabled" || value === "none";
}

/** Parses and sanitizes an array of quota entry objects from an RPC response or event. */
export function parseQuotaEntries(raw: unknown): QuotaEntryLike[] {
  if (!Array.isArray(raw)) return [];
  const entries: QuotaEntryLike[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.name !== "string" || typeof item.label !== "string") continue;
    if (typeof item.percentRemaining !== "number" || !Number.isFinite(item.percentRemaining)) continue;
    entries.push({
      name: item.name,
      label: item.label,
      percentRemaining: item.percentRemaining,
      ...(typeof item.resetTimeIso === "string" ? { resetTimeIso: item.resetTimeIso } : {}),
    });
  }
  return entries;
}

/** Parses a server-pushed `quota_updated` RPC event payload, or returns `undefined` for legacy count-only payloads. */
export function parseQuotaUpdatedEventData(raw: unknown, nowMs = Date.now()): QuotaUpdatedEventPayload | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = isRecord(raw.data) ? raw.data : raw;
  if (!Array.isArray(payload.entries)) return undefined;
  const entries = parseQuotaEntries(payload.entries);
  const text = typeof payload.text === "string" ? payload.text : "";
  const updatedAt =
    typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) && payload.updatedAt > 0
      ? payload.updatedAt
      : nowMs;
  return { entries, text, updatedAt };
}

/** Parses a structured `{ kind, untilMs?, message? }` block state from RPC status or `state_changed` events. */
export function parseBlockState(raw: unknown): AgyBlockState | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = !isBlockKind(raw.kind) && isRecord(raw.data) ? raw.data : raw;
  if (!isBlockKind(payload.kind)) return undefined;
  const untilMs =
    typeof payload.untilMs === "number" && Number.isFinite(payload.untilMs) && payload.untilMs > 0
      ? payload.untilMs
      : undefined;
  const message =
    typeof payload.message === "string" && payload.message.trim()
      ? normalizeSingleLine(payload.message)
      : undefined;
  return {
    kind: payload.kind,
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

/** Returns `true` while a cooldown or ToS disable block is actively pausing quota polling. */
export function isBlockActive(block: AgyBlockState | undefined, nowMs = Date.now()): boolean {
  if (!block || block.kind === "none") return false;
  if (block.kind === "tos_disabled") return true;
  if (typeof block.untilMs === "number" && Number.isFinite(block.untilMs)) {
    return nowMs < block.untilMs;
  }
  return true;
}

export type BlockTransition = "blocked" | "unblocked";

export interface BlockTransitionNotice {
  readonly transition: BlockTransition;
  readonly title: string;
  readonly message: string;
}

/**
 * Compares two block states and formats one concise user-facing notice when the
 * pause state changed. Returns `undefined` when the state stays blocked or unblocked,
 * so callers can toast exactly once per transition.
 */
export function formatBlockTransitionNotice(
  previous: AgyBlockState | undefined,
  next: AgyBlockState | undefined,
  nowMs = Date.now(),
): BlockTransitionNotice | undefined {
  const wasBlocked = isBlockActive(previous, nowMs);
  const isBlocked = isBlockActive(next, nowMs);
  if (wasBlocked === isBlocked) return undefined;
  if (isBlocked) {
    return {
      transition: "blocked",
      title: "Antigravity paused",
      message:
        next?.kind === "tos_disabled"
          ? "Antigravity access is disabled on this account for a Terms of Service violation."
          : "Antigravity quota is paused for a cooldown.",
    };
  }
  return {
    transition: "unblocked",
    title: "Antigravity resumed",
    message: "Antigravity quota requests are running again.",
  };
}

export interface SessionResetEventPayload {
  readonly sessionID?: string;
  readonly directory?: string;
}

/** Message shown when the server reports that an ACP session was reset. */
export const SESSION_RESET_TOAST_MESSAGE = "ACP session reset.";

/** Parses a server-pushed `session_reset` RPC event payload. */
export function parseSessionResetEvent(raw: unknown): SessionResetEventPayload | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = isRecord(raw.data) ? raw.data : raw;
  const sessionID =
    typeof payload.sessionID === "string" && payload.sessionID.trim() ? payload.sessionID.trim() : undefined;
  const directory =
    typeof payload.directory === "string" && payload.directory.trim() ? payload.directory.trim() : undefined;
  return {
    ...(sessionID !== undefined ? { sessionID } : {}),
    ...(directory !== undefined ? { directory } : {}),
  };
}

/**
 * Extracts structured cooldown/ToS block state from an RPC error payload (`quota_failed`
 * data `{ kind, untilMs, message }`), falling back to message classification for older servers.
 */
export function extractBlockStateFromRpcError(err: unknown): AgyBlockState {
  const message = formatRpcError(err);
  if (isRecord(err) && isRecord(err.data) && isBlockKind(err.data.kind) && err.data.kind !== "none") {
    const untilMs =
      typeof err.data.untilMs === "number" && Number.isFinite(err.data.untilMs) && err.data.untilMs > 0
        ? err.data.untilMs
        : undefined;
    return {
      kind: err.data.kind,
      ...(untilMs !== undefined ? { untilMs } : {}),
      message,
    };
  }
  if (TOS_DISABLED_PATTERN.test(message)) {
    return { kind: "tos_disabled", message };
  }
  if (COOLDOWN_PAUSE_PATTERN.test(message)) {
    return { kind: "cooldown", message };
  }
  return { kind: "none", message };
}

/** Formats a compact remaining duration suffix for an active cooldown (` · 45s`, ` · 2m`, ` · 1h5m`). */
export function formatCompactCooldown(untilMs: number | undefined, nowMs = Date.now()): string {
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs)) return "";
  const remainingMs = untilMs - nowMs;
  if (remainingMs <= 0) return "";
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) return ` · ${totalSec}s`;
  const totalMin = Math.ceil(totalSec / 60);
  if (totalMin >= 1440) return ` · ${Math.floor(totalMin / 1440)}d${Math.floor((totalMin % 1440) / 60)}h`;
  if (totalMin >= 60) return ` · ${Math.floor(totalMin / 60)}h${totalMin % 60}m`;
  return ` · ${totalMin}m`;
}

/** Normalizes the raw `tui` option object into the flags the TUI entry acts on. */
export function resolveTuiOptions(rawOptions: unknown): AgyTuiOptions {
  const root = isRecord(rawOptions) ? rawOptions : {};
  const rawTui = root.tui;
  if (rawTui === false) return { enabled: false, commands: false, quotaIndicator: false, sidebar: false };
  const tui = isRecord(rawTui) ? rawTui : {};
  const enabled = tui.enabled !== false;
  const commands = enabled && tui.commands !== false;
  const quotaIndicator: "auto" | boolean = !enabled
    ? false
    : typeof tui.quotaIndicator === "boolean"
      ? tui.quotaIndicator
      : "auto";
  const sidebar = enabled && tui.sidebar !== false;
  return { enabled, commands, quotaIndicator, sidebar };
}

function pluginIdentity(plugin: Record<string, unknown>): string[] {
  const values: unknown[] = [plugin.id, plugin.name, plugin.package];
  if (isRecord(plugin.source)) {
    values.push(plugin.source.package, plugin.source.target, plugin.source.path);
  }
  return values.filter((value): value is string => typeof value === "string");
}

/**
 * Detects an installed `opencode-quota` plugin from `client.plugin.list()` output,
 * accepting either the `{ data }` response or a bare array.
 */
export function hasOpencodeQuotaPlugin(plugins: unknown): boolean {
  const list = Array.isArray(plugins)
    ? plugins
    : isRecord(plugins) && Array.isArray(plugins.data)
      ? plugins.data
      : [];
  for (const plugin of list) {
    if (typeof plugin === "string") {
      if (QUOTA_PLUGIN_PATTERN.test(plugin)) return true;
      continue;
    }
    if (!isRecord(plugin)) continue;
    if (plugin.enabled === false || plugin.disabled === true) continue;
    if (isRecord(plugin.state) && plugin.state.status === "failed") continue;
    if (pluginIdentity(plugin).some((value) => QUOTA_PLUGIN_PATTERN.test(value))) return true;
  }
  return false;
}

/** Applies the `auto` rule: the built-in badge yields to an active quota plugin. */
export function shouldShowQuotaIndicator(mode: "auto" | boolean, quotaPluginActive: boolean): boolean {
  if (mode === "auto") return !quotaPluginActive;
  return mode;
}

export function formatBadgeReset(entry: QuotaEntryLike, roundedPct: number, nowMs: number): string {
  if (roundedPct >= 100) return "";
  const iso = entry.resetTimeIso;
  if (typeof iso !== "string" || iso.trim() === "") return "";
  const resetMs = Date.parse(iso);
  if (!Number.isFinite(resetMs)) return "";
  const diffMin = Math.floor((resetMs - nowMs) / 60_000);
  if (diffMin <= 0) return " · now";
  if (diffMin >= 1440) return ` · ${Math.floor(diffMin / 1440)}d${Math.floor((diffMin % 1440) / 60)}h`;
  if (diffMin >= 60) return ` · ${Math.floor(diffMin / 60)}h${diffMin % 60}m`;
  return ` · ${diffMin}m`;
}

function selectModelEntries(entries: readonly QuotaEntryLike[], modelID?: string): readonly QuotaEntryLike[] {
  const id = (modelID ?? "").toLowerCase();
  if (id.includes("claude") || id.includes("gpt")) {
    const filtered = entries.filter((entry) => /claude|gpt/i.test(`${entry.label ?? ""} ${entry.name ?? ""}`));
    return filtered.length > 0 ? filtered : entries;
  }
  if (id.includes("gemini") || id.includes("orchestrator")) {
    const filtered = entries.filter((entry) => /gemini/i.test(`${entry.label ?? ""} ${entry.name ?? ""}`));
    return filtered.length > 0 ? filtered : entries;
  }
  return entries;
}

const BAR_CELLS = 5;
const SIDEBAR_BAR_CELLS = 24;
const DIALOG_BAR_CELLS = 10;
const SIDEBAR_ALERT_MAX_CHARS = 160;

export function quotaLevel(pct: number): QuotaBadgeLevel {
  return pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
}

function buildBarCells(pct: number, cells: number): { filled: string; empty: string } {
  const filledCount = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return {
    filled: "█".repeat(filledCount),
    empty: "░".repeat(cells - filledCount),
  };
}

/**
 * Resolves an active cooldown or ToS block from structured block state (preferred)
 * or fallback alert text so alerts are never masked by stale cached quota.
 */
export function resolveActiveBlockForBadge(
  alertInput: QuotaBadgeAlertInput | undefined,
  nowMs = Date.now(),
): { readonly kind: "tos_disabled" | "cooldown"; readonly untilMs?: number } | undefined {
  if (!alertInput) return undefined;
  const block = alertInput.block;
  if (block) {
    if (block.kind === "tos_disabled") return { kind: "tos_disabled" };
    if (block.kind === "cooldown" && isBlockActive(block, nowMs)) {
      return { kind: "cooldown", ...(block.untilMs !== undefined ? { untilMs: block.untilMs } : {}) };
    }
    if (block.kind === "cooldown") {
      // Explicit cooldown already expired; do not re-trigger it from stale alert text.
      return undefined;
    }
  }
  const raw = typeof alertInput.alert === "string" ? normalizeSingleLine(alertInput.alert) : "";
  if (!raw) return undefined;
  if (TOS_DISABLED_PATTERN.test(raw)) return { kind: "tos_disabled" };
  if (COOLDOWN_PAUSE_PATTERN.test(raw)) return { kind: "cooldown" };
  return undefined;
}

/**
 * Builds the compact footer badge from the lowest remaining quota bucket in the
 * active model's quota group: a 5-cell progress bar, percentage, and reset
 * countdown. Active cooldown or ToS blocks take priority over stale cached quota.
 */
export function formatQuotaBadge(
  entries: readonly QuotaEntryLike[],
  modelID?: string,
  nowMs = Date.now(),
  alertInput?: QuotaBadgeAlertInput,
): QuotaBadgeView | undefined {
  const activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  if (activeBlock?.kind === "tos_disabled") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " disabled",
      resetText: "",
      level: "low",
    };
  }
  if (activeBlock?.kind === "cooldown") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " paused",
      resetText: formatCompactCooldown(activeBlock.untilMs, nowMs),
      level: "warn",
    };
  }

  if (!Array.isArray(entries)) return undefined;
  let lowestPct: number | undefined;
  let lowestEntry: QuotaEntryLike | undefined;
  for (const entry of selectModelEntries(entries, modelID)) {
    if (!entry || typeof entry.percentRemaining !== "number") continue;
    if (!Number.isFinite(entry.percentRemaining)) continue;
    const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    if (lowestPct === undefined || clamped < lowestPct) {
      lowestPct = clamped;
      lowestEntry = entry;
    }
  }
  if (lowestPct === undefined || lowestEntry === undefined) return undefined;
  const pct = Math.round(lowestPct);
  const level = quotaLevel(pct);
  const { filled, empty } = buildBarCells(pct, BAR_CELLS);
  const prefix = "AGY ";
  const pctText = ` ${pct}%`;
  const resetText = formatBadgeReset(lowestEntry, pct, nowMs);
  return { prefix, filled, empty, pctText, resetText, level };
}

const EMPTY_QUOTA_MESSAGE = "No Antigravity quota data available.";

function fallbackQuotaMessage(fallbackText: string): string {
  return fallbackText.trim() || EMPTY_QUOTA_MESSAGE;
}

function formatResetCountdown(resetMs: number, nowMs: number, prefix = "resets in"): string {
  const diffMin = Math.floor((resetMs - nowMs) / 60_000);
  if (diffMin <= 0) return "resetting";
  if (diffMin >= 1440) {
    return `${prefix} ${Math.floor(diffMin / 1440)}d ${Math.floor((diffMin % 1440) / 60)}h`;
  }
  if (diffMin >= 60) return `${prefix} ${Math.floor(diffMin / 60)}h ${diffMin % 60}m`;
  return `${prefix} ${diffMin}m`;
}

function formatResetCell(entry: QuotaEntryLike, roundedPct: number, nowMs: number, prefix = "resets in"): string {
  const iso = entry.resetTimeIso;
  if (typeof iso === "string" && iso.trim() !== "") {
    const resetMs = Date.parse(iso);
    if (Number.isFinite(resetMs)) return formatResetCountdown(resetMs, nowMs, prefix);
    return iso.trim();
  }
  return roundedPct >= 100 ? "full" : "";
}

/**
 * Formats the modal close-command title for a text dialog so the keymap shows
 * which dialog Enter closes, falling back to a generic label when the title is blank.
 */
export function formatDialogCloseTitle(title: string): string {
  const normalized = title.trim();
  return normalized ? `Close ${normalized.toLowerCase()}` : "Close dialog";
}

/**
 * Formats quota entries as an aligned plain-text dialog message with a label,
 * 10-cell progress bar, percentage, and compact reset countdown column.
 */
export function formatQuotaDialogMessage(
  entries: readonly QuotaEntryLike[],
  fallbackText: string,
  nowMs = Date.now(),
): string {
  if (!Array.isArray(entries) || entries.length === 0) return fallbackQuotaMessage(fallbackText);
  const rows: Array<{ label: string; bar: string; pct: string; reset: string }> = [];
  for (const entry of entries) {
    if (!entry || typeof entry.percentRemaining !== "number") continue;
    if (!Number.isFinite(entry.percentRemaining)) continue;
    const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    const roundedPct = Math.round(clamped);
    const label = (entry.label || entry.name || "Quota").trim() || "Quota";
    const { filled, empty } = buildBarCells(roundedPct, DIALOG_BAR_CELLS);
    const bar = `${filled}${empty}`;
    rows.push({
      label,
      bar,
      pct: `${roundedPct}%`,
      reset: formatResetCell(entry, roundedPct, nowMs),
    });
  }
  if (rows.length === 0) return fallbackQuotaMessage(fallbackText);
  const labelWidth = Math.max(...rows.map((row) => row.label.length));
  return rows
    .map(
      (row) =>
        `${row.label.padEnd(labelWidth)}  ${row.bar}  ${row.pct.padStart(4)}${row.reset ? `  ${row.reset}` : ""}`,
    )
    .join("\n");
}

function truncateAlert(line: string): string {
  return line.length > SIDEBAR_ALERT_MAX_CHARS
    ? `${line.slice(0, SIDEBAR_ALERT_MAX_CHARS - 1).trimEnd()}…`
    : line;
}

/**
 * Normalizes a quota pause/error string (or structured `AgyBlockState`) for compact
 * sidebar/menu display and classifies severity so ToS/disabled/errors stand out from
 * temporary cooldown pauses.
 */
export function formatSidebarAlert(
  rawAlert?: string,
  block?: AgyBlockState,
  nowMs = Date.now(),
): QuotaSidebarAlert | undefined {
  if (block) {
    if (block.kind === "tos_disabled") {
      const line = normalizeSingleLine(
        block.message ?? rawAlert ?? "Antigravity access is disabled on this account for a Terms of Service violation.",
      );
      return line ? { level: "low", text: truncateAlert(line) } : undefined;
    }
    if (block.kind === "cooldown") {
      if (!isBlockActive(block, nowMs)) return undefined;
      const line = normalizeSingleLine(block.message ?? rawAlert ?? "Antigravity cooldown active.");
      return line ? { level: "warn", text: truncateAlert(line) } : undefined;
    }
  }
  if (typeof rawAlert !== "string") return undefined;
  const line = normalizeSingleLine(rawAlert);
  if (!line) return undefined;
  const text = truncateAlert(line);
  const isTosOrDisabled = TOS_DISABLED_PATTERN.test(line);
  const isCooldownOrPause = COOLDOWN_PAUSE_PATTERN.test(line);
  const level: "warn" | "low" = isTosOrDisabled ? "low" : isCooldownOrPause ? "warn" : "low";
  return { level, text };
}

/**
 * Builds the reactive sidebar quota view showing all valid quota buckets and any
 * active pause/error alert. Returns `undefined` when neither rows nor an alert exist.
 */
export function formatQuotaSidebar(
  entries: readonly QuotaEntryLike[],
  options?: { readonly alert?: string; readonly block?: AgyBlockState; readonly nowMs?: number },
): QuotaSidebarView | undefined {
  const nowMs = options?.nowMs ?? Date.now();
  const rows: QuotaSidebarRow[] = [];
  if (Array.isArray(entries)) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || typeof entry.percentRemaining !== "number") continue;
      if (!Number.isFinite(entry.percentRemaining)) continue;
      const clamped = Math.min(100, Math.max(0, entry.percentRemaining));
      const pct = Math.round(clamped);
      const label = (entry.label || entry.name || "Quota").trim() || "Quota";
      const { filled, empty } = buildBarCells(pct, SIDEBAR_BAR_CELLS);
      rows.push({
        key: `${entry.name || label}#${i}`,
        label,
        filled,
        empty,
        pct,
        pctText: `${pct}%`,
        resetText: formatResetCell(entry, pct, nowMs, "in"),
        level: quotaLevel(pct),
      });
    }
  }
  const alert = formatSidebarAlert(options?.alert, options?.block, nowMs);
  if (rows.length === 0 && !alert) return undefined;
  return {
    title: "Antigravity Quota",
    rows,
    ...(alert ? { alert } : {}),
  };
}

/** Extracts a single-line message from an RPC failure of any shape. */
export function formatRpcError(err: unknown): string {
  let message = "";
  if (err instanceof Error && err.message.trim()) {
    message = err.message;
  } else if (typeof err === "string") {
    message = err;
  } else if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim()) {
      message = err.message;
    } else if (isRecord(err.data) && typeof err.data.message === "string") {
      message = err.data.message;
    }
  }
  const line = normalizeSingleLine(message);
  return line || "Antigravity request failed.";
}

interface QuotaSequenceGuard {
  /** Claims and returns the next monotonically increasing request sequence number. */
  next(): number;
  /** Returns true only when `seq` is the most recently issued request and has not been invalidated. */
  isLatest(seq: number): boolean;
  /** Invalidates all previously issued sequence numbers (for example, on plugin teardown). */
  invalidate(): void;
  /** Returns the current sequence number (0 before any claim or invalidation). */
  current(): number;
}

/**
 * Monotonic request-generation guard ensuring an older slow quota RPC reply
 * cannot overwrite state applied by a newer refresh, command, or teardown.
 */
export function createQuotaSequenceGuard(): QuotaSequenceGuard {
  let seq = 0;
  return {
    next() {
      seq += 1;
      return seq;
    },
    isLatest(candidate: number) {
      return candidate > 0 && candidate === seq;
    },
    invalidate() {
      seq += 1;
    },
    current() {
      return seq;
    },
  };
}

export interface ServerConnectedSource {
  readonly on?: (type: "server.connected", handler: () => void) => (() => void) | void;
}

/**
 * Subscribes to `server.connected` when supported by `context.data`, returning
 * an idempotent cleanup function that stops future callbacks after teardown.
 */
export function subscribeServerReconnect(
  data: ServerConnectedSource | undefined,
  onReconnect: () => void,
): () => void {
  if (typeof data?.on !== "function") return () => {};
  let active = true;
  const dispose = data.on("server.connected", () => {
    if (!active) return;
    onReconnect();
  });
  return () => {
    if (!active) return;
    active = false;
    if (typeof dispose === "function") dispose();
  };
}

export interface RpcEventStreamSource {
  readonly on?: (type: any, handler: (event: any) => void) => (() => void) | void;
  readonly listen?: (handler: (event: { readonly name?: string; readonly details?: any }) => void) => (() => void) | void;
}

interface AgyRpcEventHandlers {
  readonly onQuotaUpdated?: (payload: QuotaUpdatedEventPayload) => void;
  readonly onStateChanged?: (state: AgyBlockState) => void;
  readonly onSessionReset?: (payload: SessionResetEventPayload) => void;
  readonly onSettingsChanged?: (payload: AgySettingsChangedEvent) => void;
}

/**
 * Subscribes to `rpc.agy-client.*` events over the host's shared auto-reconnecting
 * `data` stream (`context.data` in TUI or `server.data` in GUI), avoiding raw
 * `rpc.events.on` SSE streams that permanently die on server restart.
 */
export function subscribeAgyRpcEvents(
  data: RpcEventStreamSource | undefined,
  handlers: AgyRpcEventHandlers,
): () => void {
  if (!data) return () => {};
  let active = true;
  const cleanups: Array<() => void> = [];

  const handleQuotaEvent = (event: unknown) => {
    if (!active || !handlers.onQuotaUpdated) return;
    const payload = parseQuotaUpdatedEventData(event);
    if (payload) handlers.onQuotaUpdated(payload);
  };

  const handleStateEvent = (event: unknown) => {
    if (!active || !handlers.onStateChanged) return;
    const state = parseBlockState(event);
    if (state) handlers.onStateChanged(state);
  };

  const handleSessionResetEvent = (event: unknown) => {
    if (!active || !handlers.onSessionReset) return;
    const payload = parseSessionResetEvent(event);
    if (payload) handlers.onSessionReset(payload);
  };

  const handleSettingsEvent = (event: unknown) => {
    if (!active || !handlers.onSettingsChanged) return;
    const payload = parseSettingsChangedEvent(event);
    if (payload) handlers.onSettingsChanged(payload);
  };

  if (typeof data.on === "function") {
    if (handlers.onQuotaUpdated) {
      const dispose = data.on(AGY_RPC_EVENT_TYPES.quotaUpdated, handleQuotaEvent);
      if (typeof dispose === "function") cleanups.push(dispose);
    }
    if (handlers.onStateChanged) {
      const dispose = data.on(AGY_RPC_EVENT_TYPES.stateChanged, handleStateEvent);
      if (typeof dispose === "function") cleanups.push(dispose);
    }
    if (handlers.onSessionReset) {
      const dispose = data.on(AGY_RPC_EVENT_TYPES.sessionReset, handleSessionResetEvent);
      if (typeof dispose === "function") cleanups.push(dispose);
    }
    if (handlers.onSettingsChanged) {
      const dispose = data.on(AGY_RPC_EVENT_TYPES.settingsChanged, handleSettingsEvent);
      if (typeof dispose === "function") cleanups.push(dispose);
    }
  } else if (typeof data.listen === "function") {
    const dispose = data.listen((entry) => {
      if (!active) return;
      const details = entry?.details;
      const type = typeof details?.type === "string" ? details.type : entry?.name;
      if (type === AGY_RPC_EVENT_TYPES.quotaUpdated) {
        handleQuotaEvent(details);
      } else if (type === AGY_RPC_EVENT_TYPES.stateChanged) {
        handleStateEvent(details);
      } else if (type === AGY_RPC_EVENT_TYPES.sessionReset) {
        handleSessionResetEvent(details);
      } else if (type === AGY_RPC_EVENT_TYPES.settingsChanged) {
        handleSettingsEvent(details);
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

const AGY_PLUGIN_ID = "opencode-agy-client" as const;
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type PluginUpdateStatus = "idle" | "checking" | "updating";

export interface PluginUpdatePrefs {
  readonly autoCheck: boolean;
  readonly lastCheckedAt: number;
}

type AgyPluginInstallInfo =
  | {
      readonly kind: "package";
      readonly target: string;
      readonly version?: string;
      readonly outdated: boolean;
      readonly updating: boolean;
    }
  | {
      readonly kind: "local";
      readonly path?: string;
    }
  | {
      readonly kind: "other";
      readonly sourceType?: string;
    }
  | {
      readonly kind: "not_found";
    };

const AGY_TARGET_PATTERN = /^opencode-agy-client(?:@|$)/i;
const AGY_LOCAL_PATH_PATTERN = /(?:^|[\\/])opencode-agy-client$/i;

function extractPluginList(plugins: unknown): unknown[] {
  if (Array.isArray(plugins)) return plugins;
  if (isRecord(plugins) && Array.isArray(plugins.data)) return plugins.data;
  return [];
}

function matchesAgyPluginEntry(entry: Record<string, unknown>): boolean {
  if (entry.id === AGY_PLUGIN_ID) return true;
  if (!isRecord(entry.source)) return false;
  const target = typeof entry.source.target === "string" ? entry.source.target.trim() : "";
  if (target && AGY_TARGET_PATTERN.test(target)) return true;
  const localPath = typeof entry.source.path === "string" ? entry.source.path.trim().replace(/[\\/]+$/, "") : "";
  return Boolean(localPath && AGY_LOCAL_PATH_PATTERN.test(localPath));
}

/**
 * Inspects `client.plugin.list()` or `client.plugin.check()` output to resolve how
 * `opencode-agy-client` is installed and whether OpenCode marks it as outdated.
 */
export function findAgyPluginInstall(plugins: unknown): AgyPluginInstallInfo {
  for (const item of extractPluginList(plugins)) {
    if (!isRecord(item) || !matchesAgyPluginEntry(item)) continue;
    const source = isRecord(item.source) ? item.source : undefined;
    const sourceType = typeof source?.type === "string" && source.type.trim() ? source.type.trim() : undefined;
    if (sourceType === "package") {
      const target = typeof source?.target === "string" ? source.target.trim() : "";
      if (target) {
        const version = typeof source?.version === "string" && source.version.trim() ? source.version.trim() : undefined;
        return {
          kind: "package",
          target,
          ...(version ? { version } : {}),
          outdated: source?.outdated === true,
          updating: source?.updating === true,
        };
      }
    }
    if (sourceType === "local") {
      const localPath = typeof source?.path === "string" && source.path.trim() ? source.path.trim() : undefined;
      return {
        kind: "local",
        ...(localPath ? { path: localPath } : {}),
      };
    }
    return {
      kind: "other",
      ...(sourceType ? { sourceType } : {}),
    };
  }
  return { kind: "not_found" };
}

/**
 * Reads `updates.autoCheck` from a legacy plugin options object. Startup no longer reads
 * plugin options; `AgyRpc` settings values drive automatic update checks.
 */
export function resolveLocalAutoCheckOption(rawOptions: unknown): boolean | undefined {
  if (!isRecord(rawOptions)) return undefined;
  const updates = isRecord(rawOptions.updates) ? rawOptions.updates : undefined;
  return updates && typeof updates.autoCheck === "boolean" ? updates.autoCheck : undefined;
}

/**
 * Returns `true` when client-side automatic update checks are enabled and the 24-hour
 * cooldown window since `lastCheckedAt` has elapsed.
 */
export function shouldRunAutoUpdateCheck(
  prefs: { readonly autoCheck?: boolean; readonly lastCheckedAt?: number } | undefined,
  nowMs = Date.now(),
  intervalMs = UPDATE_CHECK_INTERVAL_MS,
): boolean {
  if (prefs?.autoCheck === false) return false;
  const lastCheckedAt = prefs?.lastCheckedAt;
  if (typeof lastCheckedAt === "number" && Number.isFinite(lastCheckedAt) && lastCheckedAt > 0) {
    if (nowMs - lastCheckedAt < intervalMs) return false;
  }
  return true;
}

/** Formats the message shown when `plugin.check()` reports `outdated: true`. */
export function formatUpdateAvailableMessage(version?: string): string {
  return version
    ? `An update is available for ${AGY_PLUGIN_ID} (current: ${version}).`
    : `An update is available for ${AGY_PLUGIN_ID}.`;
}

/** Formats the message shown when `plugin.check()` confirms the plugin is current. */
export function formatUpToDateMessage(version?: string): string {
  return version
    ? `${AGY_PLUGIN_ID} is up to date (${version}).`
    : `${AGY_PLUGIN_ID} is up to date.`;
}

/** Formats the message shown when a manual check runs against a local-path install. */
export function formatLocalInstallMessage(localPath?: string): string {
  return localPath
    ? `${AGY_PLUGIN_ID} is loaded from a local path (${localPath}); in-app updates apply only to package installs.`
    : `${AGY_PLUGIN_ID} is loaded from a local path; in-app updates apply only to package installs.`;
}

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
  showAutoUpdateAvailable(version: string | undefined): void;
  confirmInstall(version: string | undefined): Promise<boolean>;
  showUpdating?(): (() => void) | void;
  showUpdated(): void;
  showError(message: string): void;
}

/**
 * Shared headless controller for checking and installing `opencode-agy-client` npm updates
 * across TUI and Desktop GUI adapters. Preserves abort/disposal checks and runs any
 * updating-indicator cleanup returned by `showUpdating()` in `finally`.
 */
export async function runAgyUpdateFlow(
  adapter: AgyUpdateFlowAdapter,
  options: { readonly manual: boolean },
): Promise<void> {
  if (adapter.isAborted()) return;
  const currentStatus = adapter.getStatus();
  if (currentStatus !== "idle") {
    if (options.manual) {
      adapter.showInfo(
        currentStatus === "updating"
          ? "An opencode-agy-client update is already installing."
          : "An update check is already in progress.",
      );
    }
    return;
  }

  adapter.setStatus("checking");
  try {
    const listed = await adapter.listPlugins();
    if (adapter.isAborted()) return;

    const install = findAgyPluginInstall(listed);
    if (install.kind !== "package") {
      adapter.setUpdateAvailable?.(false);
      if (options.manual) {
        adapter.showInfo(
          install.kind === "local"
            ? formatLocalInstallMessage(install.path)
            : "opencode-agy-client is not loaded as an npm package.",
        );
      }
      return;
    }

    const checked = await adapter.checkPlugin(install.target);
    if (adapter.isAborted()) return;

    await adapter.recordLastCheckedAt(Date.now());
    if (adapter.isAborted()) return;

    const checkedInstall = findAgyPluginInstall(checked);
    const resolvedInstall = checkedInstall.kind === "package" ? checkedInstall : install;
    adapter.setUpdateAvailable?.(resolvedInstall.outdated);

    if (resolvedInstall.outdated) {
      if (!options.manual) {
        adapter.showAutoUpdateAvailable(resolvedInstall.version);
        return;
      }

      const confirmed = await adapter.confirmInstall(resolvedInstall.version);
      if (adapter.isAborted() || !confirmed) return;

      adapter.setStatus("updating");
      const stopUpdating = adapter.showUpdating?.();
      try {
        await adapter.updatePlugin(resolvedInstall.target);
      } finally {
        if (typeof stopUpdating === "function") stopUpdating();
      }
      if (adapter.isAborted()) return;

      adapter.setUpdateAvailable?.(false);
      adapter.showUpdated();
      return;
    }

    if (options.manual) {
      adapter.showInfo(formatUpToDateMessage(resolvedInstall.version));
    }
  } catch (err) {
    if (options.manual && !adapter.isAborted()) {
      adapter.showError(formatRpcError(err));
    }
  } finally {
    adapter.setStatus("idle");
  }
}

export const QUOTA_BRIDGE_TOKEN_MIN_LENGTH = 32;

const QUOTA_INDICATOR_OPTIONS: readonly AgyQuotaIndicatorSetting[] = ["auto", true, false] as const;

export const AUTH_METHOD_OPTIONS: readonly AgyAuthMethodSetting[] = [
  "",
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
] as const;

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
  | {
      readonly kind: "section";
      readonly title: string;
      readonly note?: string;
    }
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

interface QuotaBridgeTokenView {
  readonly valueText: string;
  readonly description: string;
  readonly canEdit: boolean;
  readonly canClear: boolean;
}

interface QuotaBridgePortView {
  readonly valueText: string;
  readonly description: string;
  readonly canEdit: boolean;
}

const VALID_SETTINGS_ERROR_CODES = new Set<AgySettingsErrorCode>([
  "token_env_locked",
  "invalid_token",
  "port_env_locked",
  "invalid_port",
  "invalid_auth_method",
  "invalid_input",
  "storage_failed",
]);

const VALID_AUTH_METHODS = new Set<AgyAuthMethodSetting>(AUTH_METHOD_OPTIONS);
const VALID_TOKEN_SOURCES = new Set<AgyQuotaBridgeTokenSource>(["env", "storage", "none"]);
const VALID_PORT_SOURCES = new Set<AgyQuotaBridgePortSource>(["env", "storage", "default"]);
const VALID_MCP_TYPES = new Set<AgyAvailableMcpServerType>(["local", "remote", "unknown"]);
const VALID_MCP_STATUSES = new Set<AgyAvailableMcpServerStatus>([
  "connected",
  "pending",
  "disabled",
  "failed",
  "needs_auth",
  "unknown",
]);

function parseQuotaIndicator(raw: unknown): AgyQuotaIndicatorSetting {
  if (raw === true || raw === false || raw === "auto") return raw;
  return "auto";
}

function parseQuotaBridgePortNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : undefined;
}

function parseAuthMethod(raw: unknown): AgyAuthMethodSetting {
  if (typeof raw === "string" && VALID_AUTH_METHODS.has(raw as AgyAuthMethodSetting)) {
    return raw as AgyAuthMethodSetting;
  }
  return "";
}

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
      port: parseQuotaBridgePortNumber(quotaBridge.port) ?? 0,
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
    const port = parseQuotaBridgePortNumber(raw.quotaBridge.port);
    if (port !== undefined && port >= 1) quotaBridge.port = port;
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

function parseAvailableMcpServers(raw: unknown): AgyAvailableMcpServer[] {
  if (!Array.isArray(raw)) return [];
  const result: AgyAvailableMcpServer[] = [];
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
    result.push({
      name: item.name.trim(),
      type,
      status,
      ...(typeof item.disabled === "boolean" ? { disabled: item.disabled } : {}),
      ...(typeof item.codemode === "boolean" ? { codemode: item.codemode } : {}),
      codeModeEligible: item.codeModeEligible === true,
      forwardEligible: item.forwardEligible === true,
    });
  }
  return result;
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

function parseQuotaBridgePortInfo(raw: unknown): AgyQuotaBridgePortInfo {
  const record = isRecord(raw) ? raw : {};
  const source: AgyQuotaBridgePortSource =
    typeof record.source === "string" && VALID_PORT_SOURCES.has(record.source as AgyQuotaBridgePortSource)
      ? (record.source as AgyQuotaBridgePortSource)
      : "default";
  return {
    port: parseQuotaBridgePortNumber(record.port) ?? 0,
    source,
    readOnly: record.readOnly === true,
  };
}

/** Parses an `AgyRpc.getSettings` response payload into a sanitized `AgySettingsSnapshot`. */
export function parseSettingsSnapshot(raw: unknown): AgySettingsSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  const payload = !isRecord(raw.effective) && isRecord(raw.data) ? raw.data : raw;
  const effective = parseEffectiveSettings(payload.effective);
  if (!effective) return undefined;
  const updatedAt =
    typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now();
  const legacyOptionsNotice =
    typeof payload.legacyOptionsNotice === "string" && payload.legacyOptionsNotice.trim()
      ? payload.legacyOptionsNotice.trim()
      : undefined;
  return {
    effective,
    overrides: parseSettingsOverrides(payload.overrides),
    quotaBridgeToken: parseQuotaBridgeTokenInfo(payload.quotaBridgeToken),
    quotaBridgePort: parseQuotaBridgePortInfo(payload.quotaBridgePort),
    ...(legacyOptionsNotice ? { legacyOptionsNotice } : {}),
    availableMcpServers: parseAvailableMcpServers(payload.availableMcpServers),
    updatedAt,
  };
}

/**
 * Parses an `updateSettings`, `resetSettings`, or server-pushed `settings_changed`
 * RPC payload into a strongly typed `AgySettingsChangedEvent`.
 */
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
 * `"Antigravity: Settings"` stays reachable in the TUI command palette whenever the
 * TUI plugin itself is enabled, even if `tui.commands`, `tui.sidebar`, or `tui.quotaIndicator`
 * are disabled.
 */
export function isSettingsCommandReachable(options: Pick<AgyTuiOptions, "enabled">): boolean {
  return options.enabled;
}

/** Returns `true` when the non-settings utility commands should appear in the palette. */
export function areUtilityCommandsEnabled(options: Pick<AgyTuiOptions, "enabled" | "commands">): boolean {
  return options.enabled && options.commands;
}

/** Applies live `tui` settings from `settings_changed` / `getSettings` while preserving base `enabled`. */
export function applySettingsToTuiOptions(current: AgyTuiOptions, tui: AgyTuiSettings): AgyTuiOptions {
  if (!current.enabled) {
    return { enabled: false, commands: false, quotaIndicator: false, sidebar: false };
  }
  return {
    enabled: true,
    commands: tui.commands,
    quotaIndicator: tui.quotaIndicator,
    sidebar: tui.sidebar,
  };
}

/** Cycles `tui.quotaIndicator` through `"auto" -> true -> false`. */
export function cycleQuotaIndicator(
  current: AgyQuotaIndicatorSetting,
  direction: 1 | -1 = 1,
): AgyQuotaIndicatorSetting {
  const index = QUOTA_INDICATOR_OPTIONS.indexOf(current);
  const base = index >= 0 ? index : 0;
  const next = (base + direction + QUOTA_INDICATOR_OPTIONS.length) % QUOTA_INDICATOR_OPTIONS.length;
  return QUOTA_INDICATOR_OPTIONS[next]!;
}

/** Cycles fallback `authMethod` through `"" | "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform"`. */
export function cycleAuthMethod(current: AgyAuthMethodSetting, direction: 1 | -1 = 1): AgyAuthMethodSetting {
  const index = AUTH_METHOD_OPTIONS.indexOf(current);
  const base = index >= 0 ? index : 0;
  const next = (base + direction + AUTH_METHOD_OPTIONS.length) % AUTH_METHOD_OPTIONS.length;
  return AUTH_METHOD_OPTIONS[next]!;
}

export function formatQuotaIndicatorLabel(value: AgyQuotaIndicatorSetting): string {
  if (value === "auto") return "Auto";
  return value ? "On" : "Off";
}

export function formatAuthMethodLabel(value: AgyAuthMethodSetting): string {
  return value === "" ? "Auto (default)" : value;
}

export function formatBooleanLabel(value: boolean): string {
  return value ? "On" : "Off";
}

/** Summarizes a configured MCP allow/deny list for compact display in the Settings list. */
export function formatMcpListSummary(names: readonly string[]): string {
  if (names.length === 0) return "None";
  if (names.length <= 2) return names.join(", ");
  return `${names.length} selected (${names.slice(0, 2).join(", ")}, …)`;
}

/**
 * Builds the interactive MCP server picker rows for either Code Mode or MCP Forwarding,
 * including both discovered servers from `availableMcpServers` and any stale configured names
 * no longer present in `availableMcpServers` so users can remove them cleanly.
 */
export function buildMcpServerPickerItems(
  availableServers: readonly AgyAvailableMcpServer[],
  configuredNames: readonly string[],
  mode: "codeMode" | "mcpForward",
): McpServerPickerItem[] {
  const configuredSet = new Set(configuredNames);
  const knownNames = new Set<string>();
  const items: McpServerPickerItem[] = [];

  for (const server of availableServers) {
    knownNames.add(server.name);
    const eligible = mode === "codeMode" ? server.codeModeEligible : server.forwardEligible;
    const parts: string[] = [server.type, server.status];
    if (!eligible) {
      parts.push(mode === "codeMode" ? "not available in Code Mode" : "not available for forwarding");
    }
    items.push({
      name: server.name,
      selected: configuredSet.has(server.name),
      stale: false,
      eligible,
      type: server.type,
      status: server.status,
      detail: parts.join(" · "),
    });
  }

  for (const name of configuredNames) {
    if (!name.trim() || knownNames.has(name)) continue;
    knownNames.add(name);
    items.push({
      name,
      selected: true,
      stale: true,
      eligible: false,
      type: "unknown",
      status: "unknown",
      detail: "not currently configured (select to remove)",
    });
  }

  return items;
}

/** Toggles a server name in an MCP allow/deny list, returning a deduplicated copy. */
export function toggleMcpServerInList(currentList: readonly string[], serverName: string): string[] {
  const trimmed = serverName.trim();
  if (!trimmed) return [...currentList];
  if (currentList.includes(trimmed)) {
    return currentList.filter((item) => item !== trimmed);
  }
  return [...currentList, trimmed];
}

/** Formats masked Quota Bridge token metadata for TUI display without ever exposing raw secrets. */
export function formatQuotaBridgeTokenStatus(info: AgyQuotaBridgeTokenInfo): QuotaBridgeTokenView {
  const masked = info.masked || "••••••••";
  if (info.readOnly) {
    return {
      valueText: `${masked} (read-only)`,
      description: "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN). Unset the environment variable to manage the token here.",
      canEdit: false,
      canClear: false,
    };
  }
  if (info.source === "storage") {
    return {
      valueText: `${masked} (saved)`,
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

/** Formats Quota Bridge port metadata for TUI display. `0` means an automatic localhost port. */
export function formatQuotaBridgePortStatus(info: AgyQuotaBridgePortInfo): QuotaBridgePortView {
  if (info.readOnly) {
    return {
      valueText: `${info.port} (read-only)`,
      description: "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT). Unset the environment variable to manage the port here.",
      canEdit: false,
    };
  }
  if (info.source === "storage") {
    return {
      valueText: `${info.port} (saved)`,
      description: "Saved port. Press Enter to change it (1 to 65535) or clear it to Auto.",
      canEdit: true,
    };
  }
  return {
    valueText: "Auto (OS-assigned)",
    description: "Using an automatic localhost port. Press Enter to set a fixed port (1 to 65535).",
    canEdit: true,
  };
}

/** Validates a user-entered Quota Bridge port, where empty or `0` clears the override back to Auto. */
export function validateQuotaBridgePortInput(
  raw: string,
): { readonly ok: true; readonly port: number | null } | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "0") return { ok: true, port: null };
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return { ok: false, message: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto)." };
  }
  return { ok: true, port: parsed };
}

/** Validates a user-entered Quota Bridge token before sending it to `rpc.updateSettings`. */
export function validateQuotaBridgeTokenInput(
  raw: string,
): { readonly ok: true; readonly token: string } | { readonly ok: false; readonly message: string } {
  if (raw !== raw.trim()) {
    return {
      ok: false,
      message: "Quota Bridge token must not contain leading or trailing whitespace.",
    };
  }
  if (raw.length < QUOTA_BRIDGE_TOKEN_MIN_LENGTH) {
    return {
      ok: false,
      message: `Quota Bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`,
    };
  }
  return { ok: true, token: raw };
}

/** Extracts a structured `AgySettingsErrorCode` from a `settings_error` RPC rejection, if present. */
export function extractSettingsErrorCode(err: unknown): AgySettingsErrorCode | undefined {
  if (!isRecord(err)) return undefined;
  const code = isRecord(err.data) ? err.data.code : err.code;
  return typeof code === "string" && VALID_SETTINGS_ERROR_CODES.has(code as AgySettingsErrorCode)
    ? (code as AgySettingsErrorCode)
    : undefined;
}

/** Formats a `settings_error` or RPC failure into a concise single-line user-facing message. */
export function formatSettingsError(err: unknown): string {
  const code = extractSettingsErrorCode(err);
  const rawDataMsg = isRecord(err) && isRecord(err.data) && typeof err.data.message === "string"
    ? normalizeSingleLine(err.data.message)
    : "";
  const rawErrMsg =
    err instanceof Error && err.message.trim()
      ? normalizeSingleLine(err.message)
      : isRecord(err) && typeof err.message === "string" && err.message.trim()
        ? normalizeSingleLine(err.message)
        : "";
  if (!rawDataMsg && !rawErrMsg) {
    if (code === "token_env_locked") {
      return "Quota bridge token is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN).";
    }
    if (code === "invalid_token") {
      return `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`;
    }
    if (code === "port_env_locked") {
      return "Quota bridge port is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT).";
    }
    if (code === "invalid_port") {
      return "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).";
    }
    if (code === "invalid_auth_method") {
      return "Invalid authentication method.";
    }
  }
  const message = rawDataMsg || formatRpcError(err);
  if (code === "token_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_TOKEN/i.test(message)) {
    return `${message} (OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)`;
  }
  if (code === "port_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_PORT/i.test(message)) {
    return `${message} (OPENCODE_AGY_QUOTA_BRIDGE_PORT)`;
  }
  return message;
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
    if (overrides.quotaBridge.port !== undefined) count += 1;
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

/** Returns `true` if any runtime settings override is currently stored. */
export function hasAnySettingsOverride(overrides: AgySettingsOverrides | undefined): boolean {
  return countSettingsOverrides(overrides) > 0;
}

/** Builds the ordered sections and selectable rows for the TUI Antigravity Settings dialog. */
export function buildSettingsMenuRows(snapshot: AgySettingsSnapshot): SettingsMenuItem[] {
  const { effective, overrides, quotaBridgeToken } = snapshot;
  const tokenView = formatQuotaBridgeTokenStatus(quotaBridgeToken);
  const portView = formatQuotaBridgePortStatus(snapshot.quotaBridgePort);
  const hasOverrides = hasAnySettingsOverride(overrides);

  const items: SettingsMenuItem[] = [
    { kind: "section", title: "TUI", note: "Applies immediately" },
    {
      kind: "row",
      id: "tui.quotaIndicator",
      label: "Quota indicator",
      value: formatQuotaIndicatorLabel(effective.tui.quotaIndicator),
      description: "Prompt footer quota badge: Auto hides when opencode-quota is active, On always shows, Off hides.",
      overridden: overrides.tui?.quotaIndicator !== undefined,
      cycleable: true,
    },
    {
      kind: "row",
      id: "tui.sidebar",
      label: "Sidebar quota panel",
      value: formatBooleanLabel(effective.tui.sidebar),
      description: "Show Antigravity quota groups and alerts in the TUI sidebar.",
      overridden: overrides.tui?.sidebar !== undefined,
    },
    {
      kind: "row",
      id: "tui.commands",
      label: "Command palette actions",
      value: formatBooleanLabel(effective.tui.commands),
      description: "Show status, quota, refresh, and update commands in the palette. Settings stays reachable.",
      overridden: overrides.tui?.commands !== undefined,
    },

    { kind: "section", title: "Desktop GUI", note: "Applies immediately in OpenCode Desktop" },
    {
      kind: "row",
      id: "gui.quotaPill",
      label: "Composer quota pill",
      value: formatBooleanLabel(effective.gui.quotaPill),
      description: "Show the Antigravity quota pill in the OpenCode Desktop composer.",
      overridden: overrides.gui?.quotaPill !== undefined,
    },
    {
      kind: "row",
      id: "gui.commands",
      label: "Desktop palette actions",
      value: formatBooleanLabel(effective.gui.commands),
      description: "Register Antigravity actions in the OpenCode Desktop command palette.",
      overridden: overrides.gui?.commands !== undefined,
    },

    { kind: "section", title: "Updates" },
    {
      kind: "row",
      id: "updates.autoCheck",
      label: "Automatic update checks",
      value: formatBooleanLabel(effective.updates.autoCheck),
      description: "Check for new npm versions of opencode-agy-client every 24 hours.",
      overridden: overrides.updates?.autoCheck !== undefined,
    },
    {
      kind: "row",
      id: "updates.checkNow",
      label: "Check for updates now",
      value: "Run ▸",
      description: "Manually check npm for a newer version of opencode-agy-client.",
    },

    { kind: "section", title: "Bridge & Auth", note: "New ACP sessions (run /agy-refresh for active)" },
    {
      kind: "row",
      id: "codeMode.enabled",
      label: "Read-only Code Mode",
      value: formatBooleanLabel(effective.codeMode.enabled),
      description: "Expose the isolated read-only Code Mode MCP server to Antigravity sessions.",
      overridden: overrides.codeMode?.enabled !== undefined,
    },
    {
      kind: "row",
      id: "skills",
      label: "OpenCode skills bridge",
      value: formatBooleanLabel(effective.skills),
      description: "Expose read-only opencode-skill tools so Antigravity can load OpenCode skills.",
      overridden: overrides.skills !== undefined,
    },
    {
      kind: "row",
      id: "worktrees",
      label: "OpenCode worktrees bridge",
      value: formatBooleanLabel(effective.worktrees),
      description: "Expose opencode-worktree tools for listing, creating, and moving session worktrees.",
      overridden: overrides.worktrees !== undefined,
    },
    {
      kind: "row",
      id: "authMethod",
      label: "Fallback auth method",
      value: formatAuthMethodLabel(effective.authMethod),
      description: "Fallback ACP auth method when no explicit provider credential is set.",
      overridden: overrides.authMethod !== undefined,
      cycleable: true,
    },
    {
      kind: "row",
      id: "quotaBridge.enabled",
      label: "Quota HTTP bridge",
      value: formatBooleanLabel(effective.quotaBridge.enabled),
      description: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota (applies immediately).",
      overridden: overrides.quotaBridge?.enabled !== undefined,
    },
    {
      kind: "row",
      id: "quotaBridge.port",
      label: "Quota Bridge port",
      value: portView.valueText,
      description: portView.description,
      overridden: overrides.quotaBridge?.port !== undefined,
      disabled: !portView.canEdit,
    },
    {
      kind: "row",
      id: "quotaBridge.token",
      label: "Quota Bridge token",
      value: tokenView.valueText,
      description: tokenView.description,
      overridden: overrides.quotaBridge?.hasTokenOverride === true,
      disabled: !tokenView.canEdit,
    },
  ];

  if (tokenView.canClear) {
    items.push({
      kind: "row",
      id: "quotaBridge.token.clear",
      label: "Clear saved quota bridge token",
      value: "Clear",
      description: "Remove the saved token and use a temporary per-session token.",
      danger: true,
    });
  }

  items.push(
    { kind: "section", title: "MCP Servers", note: "New ACP sessions (run /agy-refresh for active)" },
    {
      kind: "row",
      id: "codeMode.mcpAllow",
      label: "Code Mode: Allowed MCP servers",
      value: `${formatMcpListSummary(effective.codeMode.mcpAllow)} ▸`,
      description: "Pick OpenCode MCP servers whose read-only tools are proxied into Code Mode.",
      overridden: overrides.codeMode?.mcpAllow !== undefined,
      submenu: true,
    },
    {
      kind: "row",
      id: "codeMode.mcpDeny",
      label: "Code Mode: Denied MCP servers",
      value: `${formatMcpListSummary(effective.codeMode.mcpDeny)} ▸`,
      description: "Exclude specific MCP servers from Code Mode proxying.",
      overridden: overrides.codeMode?.mcpDeny !== undefined,
      submenu: true,
    },
    {
      kind: "row",
      id: "mcpForward.enabled",
      label: "MCP forwarding to ACP",
      value: formatBooleanLabel(effective.mcpForward.enabled),
      description: "Forward allowlisted OpenCode MCP servers directly to agy acp sessions.",
      overridden: overrides.mcpForward?.enabled !== undefined,
    },
    {
      kind: "row",
      id: "mcpForward.allow",
      label: "MCP Forward: Allowed servers",
      value: `${formatMcpListSummary(effective.mcpForward.allow)} ▸`,
      description: "Pick OpenCode MCP servers to forward directly to Antigravity ACP sessions.",
      overridden: overrides.mcpForward?.allow !== undefined,
      submenu: true,
    },
    {
      kind: "row",
      id: "mcpForward.deny",
      label: "MCP Forward: Denied servers",
      value: `${formatMcpListSummary(effective.mcpForward.deny)} ▸`,
      description: "Exclude specific MCP servers from ACP forwarding.",
      overridden: overrides.mcpForward?.deny !== undefined,
      submenu: true,
    },

    { kind: "section", title: "Reset" },
    {
      kind: "row",
      id: "reset.all",
      label: "Reset all settings",
      value: hasOverrides ? "Reset" : "No saved settings",
      description: "Reset all saved settings back to built-in defaults.",
      danger: hasOverrides,
    },
  );

  return items;
}

/**
 * Filters Settings rows by a case-insensitive substring of their id, label, value, or description.
 * Section headers survive only when at least one row under them matches, so the filtered list keeps
 * its structure without empty headings. An empty or whitespace-only query returns the full list.
 */
export function filterSettingsMenuItems(
  items: readonly SettingsMenuItem[],
  query: string,
): readonly SettingsMenuItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const filtered: SettingsMenuItem[] = [];
  let section: SettingsMenuItem | undefined;
  let sectionEmitted = false;
  for (const item of items) {
    if (item.kind === "section") {
      section = item;
      sectionEmitted = false;
      continue;
    }
    const haystack = `${item.id} ${item.label} ${item.value} ${item.description}`.toLowerCase();
    if (!haystack.includes(needle)) continue;
    if (section && !sectionEmitted) {
      filtered.push(section);
      sectionEmitted = true;
    }
    filtered.push(item);
  }
  return filtered;
}

/** Finds the next selectable row index in a list containing section headers, wrapping or clamping cleanly. */
export function moveSelectableIndex(
  items: readonly SettingsMenuItem[],
  currentIndex: number,
  delta: number,
): number {
  const selectableIndices: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.kind === "row") selectableIndices.push(i);
  }
  if (selectableIndices.length === 0) return -1;
  const pos = selectableIndices.indexOf(currentIndex);
  if (pos === -1) return delta >= 0 ? selectableIndices[0]! : selectableIndices[selectableIndices.length - 1]!;
  const nextPos = Math.max(0, Math.min(selectableIndices.length - 1, pos + delta));
  return selectableIndices[nextPos]!;
}

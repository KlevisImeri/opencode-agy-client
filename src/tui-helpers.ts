/**
 * Pure helpers behind the optional `./tui` plugin entry (and shared with `./gui-experimental`).
 *
 * Everything here is plain TypeScript so `tsc --noEmit` covers the UI logic and
 * `src/tui.tsx` stays a thin JSX shell.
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeSingleLine(text: string): string {
  return text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
}

export type AlertSeverity = "tos_disabled" | "cooldown" | "other";

/**
 * Classifies a quota pause message. A Terms of Service or account-disable match wins over a
 * cooldown match, so a disabled account is never reported as a temporary pause.
 */
export function classifyAlertText(raw: string): AlertSeverity {
  if (TOS_DISABLED_PATTERN.test(raw)) return "tos_disabled";
  if (COOLDOWN_PAUSE_PATTERN.test(raw)) return "cooldown";
  return "other";
}

function isBlockKind(value: unknown): value is AgyBlockKind {
  return value === "cooldown" || value === "tos_disabled" || value === "none";
}

/** Validates the quota entry list shape; the RPC schema guarantees field types. */
export function parseQuotaEntries(raw: unknown): QuotaEntryLike[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item) =>
      isRecord(item) &&
      typeof item.name === "string" &&
      typeof item.label === "string" &&
      typeof item.percentRemaining === "number",
  ) as QuotaEntryLike[];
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

/**
 * Validates an `AgyRpc.status` reply into summary, optional Markdown, and optional block state.
 * JSON-Schema RPC methods type their output as `unknown`, so this is the decoding boundary.
 */
export function parseStatusResponse(raw: unknown): AgyStatusResponse {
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

/** Validates an `AgyRpc.quota` reply into typed text and quota entries. */
export function parseQuotaResponse(raw: unknown): AgyQuotaResponse {
  const record = isRecord(raw) ? raw : {};
  const text = typeof record.text === "string" ? record.text : "";
  return { text, entries: parseQuotaEntries(record.entries) };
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
  const untilMs = typeof payload.untilMs === "number" ? payload.untilMs : undefined;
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

export interface BlockAlertState {
  readonly block?: AgyBlockState;
  readonly alert?: string;
}

/** One quota-related event whose effect on the block/alert pair is shared by every UI entry. */
export type BlockAlertEvent =
  | { readonly kind: "state_changed"; readonly block: AgyBlockState }
  | { readonly kind: "quota_updated" }
  | { readonly kind: "session_reset" };

export interface BlockAlertTransition {
  readonly block: AgyBlockState;
  readonly alert: string;
  readonly wasBlocked: boolean;
  readonly isBlocked: boolean;
  /** True only when polling was paused and the event resumed it, so callers can refetch once. */
  readonly resumed: boolean;
  readonly notice?: BlockTransitionNotice;
}

const NO_BLOCK_STATE: AgyBlockState = { kind: "none" };

/**
 * Computes the next block/alert pair for a pushed `state_changed`, `quota_updated`, or
 * `session_reset` event. A ToS disable latch survives `session_reset`; a cooldown clears with
 * the ACP session so every surface resumes polling identically after a reset.
 */
export function nextBlockAlertState(
  previous: BlockAlertState | undefined,
  event: BlockAlertEvent,
  nowMs = Date.now(),
): BlockAlertTransition {
  const previousBlock = previous?.block;
  const wasBlocked = isBlockActive(previousBlock, nowMs);
  let block: AgyBlockState;
  let alert: string;
  let notice: BlockTransitionNotice | undefined;
  switch (event.kind) {
    case "state_changed":
      block = event.block;
      alert = block.kind === "none" ? "" : (block.message ?? "");
      notice = formatBlockTransitionNotice(previousBlock, block, nowMs);
      break;
    case "session_reset":
      // Only a ToS disable latch is identity-level; a cooldown clears with the ACP session.
      block = previousBlock?.kind === "tos_disabled" ? previousBlock : NO_BLOCK_STATE;
      alert = block.kind === "none" ? "" : (previous?.alert ?? block.message ?? "");
      break;
    default:
      block = NO_BLOCK_STATE;
      alert = "";
      break;
  }
  const isBlocked = isBlockActive(block, nowMs);
  return {
    block,
    alert,
    wasBlocked,
    isBlocked,
    resumed: wasBlocked && !isBlocked,
    ...(notice ? { notice } : {}),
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
  const severity = classifyAlertText(message);
  if (severity !== "other") {
    return { kind: severity, message };
  }
  return { kind: "none", message };
}

/**
 * Formats whole minutes as `3d2h`, `2h15m`, or `45m`. `unitSeparator` is the space between
 * the day/hour and hour/minute parts, so each surface keeps its exact existing copy.
 */
export function formatDurationMinutes(totalMinutes: number, unitSeparator = ""): string {
  if (totalMinutes >= 1440) {
    return `${Math.floor(totalMinutes / 1440)}d${unitSeparator}${Math.floor((totalMinutes % 1440) / 60)}h`;
  }
  if (totalMinutes >= 60) {
    return `${Math.floor(totalMinutes / 60)}h${unitSeparator}${totalMinutes % 60}m`;
  }
  return `${totalMinutes}m`;
}

/** Formats a compact remaining duration suffix for an active cooldown (` · 45s`, ` · 2m`, ` · 1h5m`). */
export function formatCompactCooldown(untilMs: number | undefined, nowMs = Date.now()): string {
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs)) return "";
  const remainingMs = untilMs - nowMs;
  if (remainingMs <= 0) return "";
  const totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) return ` · ${totalSec}s`;
  return ` · ${formatDurationMinutes(Math.ceil(totalSec / 60))}`;
}

/** Normalizes the raw `tui` option object into the flags the TUI entry acts on. */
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

// `@opencode/plugin` exposes the generated plugin-list types through its context, not as named re-exports.
type PluginInfo = Awaited<ReturnType<Plugin.Context["plugin"]["list"]>>["data"][number];
type PluginSource = PluginInfo["source"];

function isPluginSource(value: unknown): value is PluginSource {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "builtin":
    case "sdk":
      return true;
    case "package":
      return typeof value.target === "string";
    case "local":
      return typeof value.path === "string";
    default:
      return false;
  }
}

type PluginEntry = Pick<PluginInfo, "id" | "source"> & { readonly state?: PluginInfo["state"] };

function isPluginEntry(value: unknown): value is PluginEntry {
  return isRecord(value) && isPluginSource(value.source);
}

/**
 * Unwraps `client.plugin.list()` output and Rune `Server.RequestAsync` `/api/plugin` responses,
 * which nest the plugin array under `data` up to three levels deep.
 */
export function extractPluginList(plugins: unknown): PluginEntry[] {
  let current: unknown = plugins;
  for (let depth = 0; depth < 3; depth += 1) {
    if (Array.isArray(current)) return current.filter(isPluginEntry);
    if (!isRecord(current)) return [];
    if (Array.isArray(current.data)) return current.data.filter(isPluginEntry);
    current = current.data;
  }
  return [];
}

function pluginSourceIdentity(source: PluginSource): string[] {
  switch (source.type) {
    case "package":
      return [source.target];
    case "local":
      return [source.path];
    default:
      return [];
  }
}

/**
 * Detects an installed `opencode-quota` plugin from `client.plugin.list()` output,
 * accepting either the `{ data }` response or a bare array.
 */
export function hasOpencodeQuotaPlugin(plugins: unknown): boolean {
  for (const plugin of extractPluginList(plugins)) {
    if (isRecord(plugin.state) && plugin.state.status === "failed") continue;
    const values = [plugin.id, ...pluginSourceIdentity(plugin.source)];
    if (values.some((value) => typeof value === "string" && QUOTA_PLUGIN_PATTERN.test(value))) return true;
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
  return ` · ${formatDurationMinutes(diffMin)}`;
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

export interface NormalizedQuotaEntry {
  readonly index: number;
  /** Stable row key: the raw bucket name, or the display label when the name is empty. */
  readonly key: string;
  readonly label: string;
  /** Clamped remaining percentage rounded to a whole number for display. */
  readonly pct: number;
  /** Clamped remaining percentage before rounding, used to pick the lowest bucket. */
  readonly remaining: number;
  readonly entry: QuotaEntryLike;
}

/**
 * Validates and normalizes quota entries once for every surface: drops malformed rows,
 * clamps each percentage, and resolves the display label used by badges, dialogs, and the sidebar.
 */
export function normalizeQuotaEntries(entries: readonly QuotaEntryLike[] | undefined): NormalizedQuotaEntry[] {
  if (!Array.isArray(entries)) return [];
  const normalized: NormalizedQuotaEntry[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining)) continue;
    const remaining = Math.min(100, Math.max(0, entry.percentRemaining));
    const label = (entry.label || entry.name || "Quota").trim() || "Quota";
    normalized.push({
      index,
      key: `${entry.name || label}#${index}`,
      label,
      pct: Math.round(remaining),
      remaining,
      entry,
    });
  }
  return normalized;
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
  const severity = classifyAlertText(raw);
  if (severity === "tos_disabled") return { kind: "tos_disabled" };
  if (severity === "cooldown") return { kind: "cooldown" };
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
  let lowest: NormalizedQuotaEntry | undefined;
  for (const item of normalizeQuotaEntries(selectModelEntries(entries, modelID))) {
    if (!lowest || item.remaining < lowest.remaining) {
      lowest = item;
    }
  }
  if (!lowest) return undefined;
  const { filled, empty } = buildBarCells(lowest.pct, BAR_CELLS);
  return {
    prefix: "AGY ",
    filled,
    empty,
    pctText: ` ${lowest.pct}%`,
    resetText: formatBadgeReset(lowest.entry, lowest.pct, nowMs),
    level: quotaLevel(lowest.pct),
  };
}

const EMPTY_QUOTA_MESSAGE = "No Antigravity quota data available.";

function fallbackQuotaMessage(fallbackText: string | undefined): string {
  return fallbackText?.trim() || EMPTY_QUOTA_MESSAGE;
}

function formatResetCountdown(resetMs: number, nowMs: number, prefix = "resets in"): string {
  const diffMin = Math.floor((resetMs - nowMs) / 60_000);
  if (diffMin <= 0) return "resetting";
  return `${prefix} ${formatDurationMinutes(diffMin, " ")}`;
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
  fallbackText?: string,
  nowMs = Date.now(),
): string {
  const rows = normalizeQuotaEntries(entries).map((item) => {
    const { filled, empty } = buildBarCells(item.pct, DIALOG_BAR_CELLS);
    return {
      label: item.label,
      bar: `${filled}${empty}`,
      pct: `${item.pct}%`,
      reset: formatResetCell(item.entry, item.pct, nowMs),
    };
  });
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
  const level: "warn" | "low" = classifyAlertText(line) === "cooldown" ? "warn" : "low";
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
  const rows: QuotaSidebarRow[] = normalizeQuotaEntries(entries).map((item) => {
    const { filled, empty } = buildBarCells(item.pct, SIDEBAR_BAR_CELLS);
    return {
      key: item.key,
      label: item.label,
      filled,
      empty,
      pct: item.pct,
      pctText: `${item.pct}%`,
      resetText: formatResetCell(item.entry, item.pct, nowMs, "in"),
      level: quotaLevel(item.pct),
    };
  });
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
  readonly on: (type: "server.connected", handler: () => void) => (() => void) | void;
}

/**
 * Subscribes to `server.connected` on the host's shared `context.data` stream,
 * returning an idempotent cleanup function that stops future callbacks after teardown.
 */
export function subscribeServerReconnect(
  data: ServerConnectedSource | undefined,
  onReconnect: () => void,
): () => void {
  if (!data) return () => {};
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
  readonly on: (type: any, handler: (event: any) => void) => (() => void) | void;
}

interface AgyRpcEventHandlers {
  readonly onQuotaUpdated?: (payload: QuotaUpdatedEventPayload) => void;
  readonly onStateChanged?: (state: AgyBlockState) => void;
  readonly onSessionReset?: (payload: SessionResetEventPayload) => void;
  readonly onSettingsChanged?: (payload: AgySettingsChangedEvent) => void;
}

interface AgyRpcEventBinding {
  readonly type: string;
  readonly handlerName: keyof AgyRpcEventHandlers;
  readonly parse: (raw: unknown) => unknown;
}

const AGY_RPC_EVENT_BINDINGS: readonly AgyRpcEventBinding[] = [
  {
    type: AGY_RPC_EVENT_TYPES.quotaUpdated,
    handlerName: "onQuotaUpdated",
    parse: (raw) => parseQuotaUpdatedEventData(raw),
  },
  { type: AGY_RPC_EVENT_TYPES.stateChanged, handlerName: "onStateChanged", parse: (raw) => parseBlockState(raw) },
  {
    type: AGY_RPC_EVENT_TYPES.sessionReset,
    handlerName: "onSessionReset",
    parse: (raw) => parseSessionResetEvent(raw),
  },
  {
    type: AGY_RPC_EVENT_TYPES.settingsChanged,
    handlerName: "onSettingsChanged",
    parse: (raw) => parseSettingsChangedEvent(raw),
  },
];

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

  for (const binding of AGY_RPC_EVENT_BINDINGS) {
    const handler = handlers[binding.handlerName] as ((payload: unknown) => void) | undefined;
    if (!handler) continue;
    const dispose = data.on(binding.type, (event: unknown) => {
      if (!active) return;
      const payload = binding.parse(event);
      if (payload !== undefined) handler(payload);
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

export const AGY_PLUGIN_ID = "opencode-agy-client" as const;
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Shared background quota refresh cadence for the TUI, Desktop GUI, and Rune surfaces. */
export const QUOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
/** Shared delay before the first automatic update check of a session. */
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

function matchesAgyPluginEntry(entry: PluginEntry): boolean {
  if (entry.id === AGY_PLUGIN_ID) return true;
  switch (entry.source.type) {
    case "package": {
      const target = entry.source.target.trim();
      return Boolean(target && AGY_TARGET_PATTERN.test(target));
    }
    case "local": {
      const localPath = entry.source.path.trim().replace(/[\\/]+$/, "");
      return Boolean(localPath && AGY_LOCAL_PATH_PATTERN.test(localPath));
    }
    default:
      return false;
  }
}

/**
 * Inspects `client.plugin.list()` or `client.plugin.check()` output to resolve how
 * `opencode-agy-client` is installed and whether OpenCode marks it as outdated.
 */
export function findAgyPluginInstall(plugins: unknown): AgyPluginInstallInfo {
  for (const item of extractPluginList(plugins)) {
    if (!matchesAgyPluginEntry(item)) continue;
    const source = item.source;
    if (source.type === "package") {
      const target = source.target.trim();
      if (target) {
        const version = typeof source.version === "string" && source.version.trim() ? source.version.trim() : undefined;
        return {
          kind: "package",
          target,
          ...(version ? { version } : {}),
          outdated: source.outdated === true,
          updating: source.updating === true,
        };
      }
    }
    if (source.type === "local") {
      const localPath = source.path.trim() ? source.path.trim() : undefined;
      return {
        kind: "local",
        ...(localPath ? { path: localPath } : {}),
      };
    }
    return { kind: "other", sourceType: source.type };
  }
  return { kind: "not_found" };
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
  showAutoUpdateAvailable(version: string | undefined, install?: AgyPackageInstallInfo): void;
  confirmInstall(version: string | undefined): Promise<boolean>;
  showUpdating?(): (() => void) | void;
  showUpdated(): void;
  showError(message: string): void;
  /** Formats the manual info message for an install that cannot be updated in-app. */
  describeUnavailableInstall?(install: Exclude<AgyPluginInstallInfo, AgyPackageInstallInfo>): string;
  /** Mirrors the manual error toast for failed background checks. */
  readonly reportAutoCheckErrors?: boolean;
}

/** Default manual info message for an install that is not an updatable npm package. */
function formatUnavailableInstallMessage(install: Exclude<AgyPluginInstallInfo, AgyPackageInstallInfo>): string {
  return install.kind === "local"
    ? formatLocalInstallMessage(install.path)
    : "opencode-agy-client is not loaded as an npm package.";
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
          adapter.describeUnavailableInstall
            ? adapter.describeUnavailableInstall(install)
            : formatUnavailableInstallMessage(install),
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
        adapter.showAutoUpdateAvailable(resolvedInstall.version, resolvedInstall);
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
    if (!adapter.isAborted() && (options.manual || adapter.reportAutoCheckErrors === true)) {
      adapter.showError(formatRpcError(err));
    }
  } finally {
    adapter.setStatus("idle");
  }
}

export interface AutoUpdateCheckOptions {
  readonly shouldCheck: () => boolean;
  readonly run: () => void;
  readonly isDisposed?: () => boolean;
}

export interface AutoUpdateScheduleOptions {
  /** Host timer override; the TUI and Desktop GUI use the default `setTimeout` scheduler. */
  readonly schedule?: (task: () => void, delayMs: number) => () => void;
  readonly delayMs?: number;
}

/**
 * Schedules one delayed automatic update check behind the shared 24-hour
 * `shouldRunAutoUpdateCheck` gate, returning a cancel function for plugin teardown.
 */
export function scheduleAutoUpdateCheck(
  check: AutoUpdateCheckOptions,
  options?: AutoUpdateScheduleOptions,
): () => void {
  const delayMs = options?.delayMs ?? AUTO_UPDATE_DELAY_MS;
  const task = () => {
    if (check.isDisposed?.() === true) return;
    if (!check.shouldCheck()) return;
    check.run();
  };
  const schedule = options?.schedule;
  if (schedule) return schedule(task, delayMs);
  const timer = setTimeout(task, delayMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}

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

function asStringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? (raw as string[]) : [];
}

function parseEffectiveSettings(raw: unknown): AgyEffectiveSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const tui = isRecord(raw.tui) ? raw.tui : {};
  const gui = isRecord(raw.gui) ? raw.gui : {};
  const updates = isRecord(raw.updates) ? raw.updates : {};
  const codeMode = isRecord(raw.codeMode) ? raw.codeMode : {};
  const quotaBridge = isRecord(raw.quotaBridge) ? raw.quotaBridge : {};
  const mcpForward = isRecord(raw.mcpForward) ? raw.mcpForward : {};
  return {
    tui: {
      quotaIndicator: (tui.quotaIndicator ?? "auto") as AgyQuotaIndicatorSetting,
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
      mcpAllow: asStringArray(codeMode.mcpAllow),
      mcpDeny: asStringArray(codeMode.mcpDeny),
    },
    skills: raw.skills !== false,
    worktrees: raw.worktrees !== false,
    quotaBridge: {
      enabled: quotaBridge.enabled !== false,
      port: typeof quotaBridge.port === "number" ? quotaBridge.port : 0,
    },
    authMethod: (raw.authMethod ?? "") as AgyAuthMethodSetting,
    mcpForward: {
      enabled: mcpForward.enabled !== false,
      allow: asStringArray(mcpForward.allow),
      deny: asStringArray(mcpForward.deny),
    },
  };
}

function parseSettingsOverrides(raw: unknown): AgySettingsOverrides {
  return isRecord(raw) ? (raw as unknown as AgySettingsOverrides) : {};
}

function parseAvailableMcpServers(raw: unknown): AgyAvailableMcpServer[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item) => isRecord(item) && typeof item.name === "string" && item.name.trim() !== "",
  ) as AgyAvailableMcpServer[];
}

function parseQuotaBridgeTokenInfo(raw: unknown): AgyQuotaBridgeTokenInfo {
  const record = isRecord(raw) ? raw : {};
  const masked = typeof record.masked === "string" && record.masked.trim() ? record.masked.trim() : undefined;
  return {
    configured: record.configured === true,
    source: (record.source ?? "none") as AgyQuotaBridgeTokenSource,
    readOnly: record.readOnly === true,
    ...(masked ? { masked } : {}),
  };
}

function parseQuotaBridgePortInfo(raw: unknown): AgyQuotaBridgePortInfo {
  const record = isRecord(raw) ? raw : {};
  return {
    port: typeof record.port === "number" ? record.port : 0,
    source: (record.source ?? "default") as AgyQuotaBridgePortSource,
    readOnly: record.readOnly === true,
  };
}

/** Parses an `AgyRpc.getSettings` response payload into a render-safe `AgySettingsSnapshot`. */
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
    changedKeys: asStringArray(payload.changedKeys),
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

export interface McpServerRowEntry {
  readonly name: string;
  /** `false` when the name is only present in a configured allow/deny list. */
  readonly available: boolean;
  readonly eligible: boolean;
  readonly allow: boolean;
  readonly deny: boolean;
  readonly server?: AgyAvailableMcpServer;
}

/**
 * Builds the shared MCP row core for Code Mode and ACP forwarding: every discovered server
 * (deduplicated by trimmed name, with scope eligibility and allow/deny membership) followed by
 * configured names that are no longer present so each surface can render a removable stale row.
 */
export function buildMcpServerRowEntries(
  availableServers: readonly AgyAvailableMcpServer[],
  allow: readonly string[],
  deny: readonly string[],
  scope: "codeMode" | "mcpForward",
): McpServerRowEntry[] {
  const allowSet = new Set(allow);
  const denySet = new Set(deny);
  const seen = new Set<string>();
  const entries: McpServerRowEntry[] = [];

  for (const server of availableServers) {
    const name = server.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    entries.push({
      name,
      available: true,
      eligible: scope === "codeMode" ? server.codeModeEligible : server.forwardEligible,
      allow: allowSet.has(name),
      deny: denySet.has(name),
      server,
    });
  }

  for (const name of [...new Set([...allow, ...deny])]) {
    if (!name.trim() || seen.has(name)) continue;
    seen.add(name);
    entries.push({
      name,
      available: false,
      eligible: false,
      allow: allowSet.has(name),
      deny: denySet.has(name),
    });
  }

  return entries;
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
  return buildMcpServerRowEntries(availableServers, configuredNames, [], mode).map((entry) => {
    const server = entry.server;
    if (!entry.available || !server) {
      return {
        name: entry.name,
        selected: true,
        stale: true,
        eligible: false,
        type: "unknown",
        status: "unknown",
        detail: "not currently configured (select to remove)",
      };
    }
    const parts: string[] = [server.type, server.status];
    if (!entry.eligible) {
      parts.push(mode === "codeMode" ? "not available in Code Mode" : "not available for forwarding");
    }
    return {
      name: entry.name,
      selected: entry.allow,
      stale: false,
      eligible: entry.eligible,
      type: server.type,
      status: server.status,
      detail: parts.join(" · "),
    };
  });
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

export type QuotaBridgeSecretState =
  | { readonly kind: "env"; readonly masked: string }
  | { readonly kind: "stored"; readonly masked: string }
  | { readonly kind: "auto" };

/** Resolves where an active Quota Bridge token comes from, with a display-safe mask. */
export function resolveQuotaBridgeTokenState(info: AgyQuotaBridgeTokenInfo): QuotaBridgeSecretState {
  const masked = info.masked || "••••••••";
  if (info.readOnly) return { kind: "env", masked };
  if (info.source === "storage") return { kind: "stored", masked };
  return { kind: "auto" };
}

export type QuotaBridgePortState = "env" | "stored" | "auto";

/** Resolves where an active Quota Bridge port comes from. */
export function resolveQuotaBridgePortState(info: AgyQuotaBridgePortInfo): QuotaBridgePortState {
  if (info.readOnly) return "env";
  if (info.source === "storage") return "stored";
  return "auto";
}

/** Formats masked Quota Bridge token metadata for TUI display without ever exposing raw secrets. */
export function formatQuotaBridgeTokenStatus(info: AgyQuotaBridgeTokenInfo): QuotaBridgeTokenView {
  const state = resolveQuotaBridgeTokenState(info);
  switch (state.kind) {
    case "env":
      return {
        valueText: `${state.masked} (read-only)`,
        description: "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN). Unset the environment variable to manage the token here.",
        canEdit: false,
        canClear: false,
      };
    case "stored":
      return {
        valueText: `${state.masked} (saved)`,
        description: `Saved token. Press Enter to replace it (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters) or clear it below.`,
        canEdit: true,
        canClear: true,
      };
    default:
      return {
        valueText: "Auto (per-session)",
        description: `Using a temporary per-session token. Press Enter to set a fixed token (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters).`,
        canEdit: true,
        canClear: false,
      };
  }
}

/** Formats Quota Bridge port metadata for TUI display. `0` means an automatic localhost port. */
export function formatQuotaBridgePortStatus(info: AgyQuotaBridgePortInfo): QuotaBridgePortView {
  switch (resolveQuotaBridgePortState(info)) {
    case "env":
      return {
        valueText: `${info.port} (read-only)`,
        description: "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT). Unset the environment variable to manage the port here.",
        canEdit: false,
      };
    case "stored":
      return {
        valueText: `${info.port} (saved)`,
        description: "Saved port. Press Enter to change it (1 to 65535) or clear it to Auto.",
        canEdit: true,
      };
    default:
      return {
        valueText: "Auto (OS-assigned)",
        description: "Using an automatic localhost port. Press Enter to set a fixed port (1 to 65535).",
        canEdit: true,
      };
  }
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
  const row = (
    id: SettingsRowId,
    label: string,
    value: string,
    description: string,
    extras: {
      readonly overridden?: boolean;
      readonly disabled?: boolean;
      readonly danger?: boolean;
      readonly cycleable?: boolean;
      readonly submenu?: boolean;
    } = {},
  ): SettingsMenuItem => ({ kind: "row", id, label, value, description, ...extras });

  const items: SettingsMenuItem[] = [
    { kind: "section", title: "TUI", note: "Applies immediately" },
    row(
      "tui.quotaIndicator",
      "Quota indicator",
      formatQuotaIndicatorLabel(effective.tui.quotaIndicator),
      "Prompt footer quota badge: Auto hides when opencode-quota is active, On always shows, Off hides.",
      { overridden: overrides.tui?.quotaIndicator !== undefined, cycleable: true },
    ),
    row("tui.sidebar", "Sidebar quota panel", formatBooleanLabel(effective.tui.sidebar), "Show Antigravity quota groups and alerts in the TUI sidebar.", {
      overridden: overrides.tui?.sidebar !== undefined,
    }),
    row("tui.commands", "Command palette actions", formatBooleanLabel(effective.tui.commands), "Show status, quota, refresh, and update commands in the palette. Settings stays reachable.", {
      overridden: overrides.tui?.commands !== undefined,
    }),

    { kind: "section", title: "Desktop GUI", note: "Applies immediately in OpenCode Desktop" },
    row("gui.quotaPill", "Composer quota pill", formatBooleanLabel(effective.gui.quotaPill), "Show the Antigravity quota pill in the OpenCode Desktop composer.", {
      overridden: overrides.gui?.quotaPill !== undefined,
    }),
    row("gui.commands", "Desktop palette actions", formatBooleanLabel(effective.gui.commands), "Register Antigravity actions in the OpenCode Desktop command palette.", {
      overridden: overrides.gui?.commands !== undefined,
    }),

    { kind: "section", title: "Updates" },
    row("updates.autoCheck", "Automatic update checks", formatBooleanLabel(effective.updates.autoCheck), "Check for new npm versions of opencode-agy-client every 24 hours.", {
      overridden: overrides.updates?.autoCheck !== undefined,
    }),
    row("updates.checkNow", "Check for updates now", "Run ▸", "Manually check npm for a newer version of opencode-agy-client."),

    { kind: "section", title: "Bridge & Auth", note: "New ACP sessions (run /agy-refresh for active)" },
    row("codeMode.enabled", "Read-only Code Mode", formatBooleanLabel(effective.codeMode.enabled), "Expose the isolated read-only Code Mode MCP server to Antigravity sessions.", {
      overridden: overrides.codeMode?.enabled !== undefined,
    }),
    row("skills", "OpenCode skills bridge", formatBooleanLabel(effective.skills), "Expose read-only opencode-skill tools so Antigravity can load OpenCode skills.", {
      overridden: overrides.skills !== undefined,
    }),
    row("worktrees", "OpenCode worktrees bridge", formatBooleanLabel(effective.worktrees), "Expose opencode-worktree tools for listing, creating, and moving session worktrees.", {
      overridden: overrides.worktrees !== undefined,
    }),
    row("authMethod", "Fallback auth method", formatAuthMethodLabel(effective.authMethod), "Fallback ACP auth method when no explicit provider credential is set.", {
      overridden: overrides.authMethod !== undefined,
      cycleable: true,
    }),
    row("quotaBridge.enabled", "Quota HTTP bridge", formatBooleanLabel(effective.quotaBridge.enabled), "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota (applies immediately).", {
      overridden: overrides.quotaBridge?.enabled !== undefined,
    }),
    row("quotaBridge.port", "Quota Bridge port", portView.valueText, portView.description, {
      overridden: overrides.quotaBridge?.port !== undefined,
      disabled: !portView.canEdit,
    }),
    row("quotaBridge.token", "Quota Bridge token", tokenView.valueText, tokenView.description, {
      overridden: overrides.quotaBridge?.hasTokenOverride === true,
      disabled: !tokenView.canEdit,
    }),
  ];

  if (tokenView.canClear) {
    items.push(
      row("quotaBridge.token.clear", "Clear saved quota bridge token", "Clear", "Remove the saved token and use a temporary per-session token.", {
        danger: true,
      }),
    );
  }

  items.push(
    { kind: "section", title: "MCP Servers", note: "New ACP sessions (run /agy-refresh for active)" },
    row("codeMode.mcpAllow", "Code Mode: Allowed MCP servers", `${formatMcpListSummary(effective.codeMode.mcpAllow)} ▸`, "Pick OpenCode MCP servers whose read-only tools are proxied into Code Mode.", {
      overridden: overrides.codeMode?.mcpAllow !== undefined,
      submenu: true,
    }),
    row("codeMode.mcpDeny", "Code Mode: Denied MCP servers", `${formatMcpListSummary(effective.codeMode.mcpDeny)} ▸`, "Exclude specific MCP servers from Code Mode proxying.", {
      overridden: overrides.codeMode?.mcpDeny !== undefined,
      submenu: true,
    }),
    row("mcpForward.enabled", "MCP forwarding to ACP", formatBooleanLabel(effective.mcpForward.enabled), "Forward allowlisted OpenCode MCP servers directly to agy acp sessions.", {
      overridden: overrides.mcpForward?.enabled !== undefined,
    }),
    row("mcpForward.allow", "MCP Forward: Allowed servers", `${formatMcpListSummary(effective.mcpForward.allow)} ▸`, "Pick OpenCode MCP servers to forward directly to Antigravity ACP sessions.", {
      overridden: overrides.mcpForward?.allow !== undefined,
      submenu: true,
    }),
    row("mcpForward.deny", "MCP Forward: Denied servers", `${formatMcpListSummary(effective.mcpForward.deny)} ▸`, "Exclude specific MCP servers from ACP forwarding.", {
      overridden: overrides.mcpForward?.deny !== undefined,
      submenu: true,
    }),

    { kind: "section", title: "Reset" },
    row("reset.all", "Reset all settings", hasOverrides ? "Reset" : "No saved settings", "Reset all saved settings back to built-in defaults.", {
      danger: hasOverrides,
    }),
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

export type AgyCommandSection = "session" | "model" | "general";

export interface AgyCommandDescriptor {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly keywords: string;
  readonly group: string;
  /** Desktop command-palette grouping. */
  readonly section: AgyCommandSection;
}

/**
 * One command table shared by the TUI palette, the Desktop palette, and Rune. Each surface adds
 * its own id prefix, `enabled` gate, dynamic auto-update title, and `run` handler.
 */
export const AGY_COMMAND_DESCRIPTORS: readonly AgyCommandDescriptor[] = [
  {
    id: "status",
    title: "Antigravity: Show status",
    description: "Show Antigravity ACP bridge and session status",
    keywords: "antigravity agy acp status",
    group: "Antigravity",
    section: "session",
  },
  {
    id: "status.verbose",
    title: "Antigravity: Show verbose status",
    description: "Show detailed Antigravity ACP diagnostics and session state",
    keywords: "antigravity agy acp status verbose diagnostics",
    group: "Antigravity",
    section: "session",
  },
  {
    id: "quota",
    title: "Antigravity: Show quota",
    description: "Fetch and display remaining Antigravity model quota",
    keywords: "antigravity agy quota usage limits",
    group: "Antigravity",
    section: "model",
  },
  {
    id: "refresh",
    title: "Antigravity: Refresh ACP session",
    description: "Drop the active Antigravity ACP process while preserving OpenCode chat history",
    keywords: "antigravity agy acp refresh reset restart",
    group: "Antigravity",
    section: "session",
  },
  {
    id: "update.check",
    title: "Antigravity: Check for updates",
    description: "Check for opencode-agy-client updates and install if available",
    keywords: "antigravity agy update upgrade version check",
    group: "Antigravity",
    section: "general",
  },
  {
    id: "update.auto",
    title: "Antigravity: Toggle automatic update checks",
    description: "Toggle automatic 24-hour update checks for opencode-agy-client",
    keywords: "antigravity agy update auto check toggle",
    group: "Antigravity",
    section: "general",
  },
];

/** Titles for the auto-update command while the TUI or Desktop palette shows its live state. */
export const AUTO_UPDATE_COMMAND_TITLES = {
  on: "Antigravity: Automatic update checks (On)",
  off: "Antigravity: Automatic update checks (Off)",
} as const;

export function findAgyCommandDescriptor(id: string): AgyCommandDescriptor | undefined {
  return AGY_COMMAND_DESCRIPTORS.find((descriptor) => descriptor.id === id);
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

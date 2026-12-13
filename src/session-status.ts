import { scrubSecrets, shortenQuotaGroup, type AgyQuotaBucket } from "./binary.js";
import { formatCooldownDuration, type QuotaBucket, type QuotaErrorKind } from "./prompt-guard.js";

export type BridgeAuthSource = "connection" | "option" | "environment" | "cached-login";
export type StatusCooldownBucket = "global" | QuotaBucket;

export interface AgyStatusFormatOptions {
  readonly verbose?: boolean;
}

export interface AgyStatusSnapshot {
  readonly pluginVersion: string;
  readonly agyVersion?: string;
  readonly agyBinaryPath?: string;
  readonly agyBinaryError?: string;
  readonly nativeCommandCount?: number;
  readonly auth: {
    readonly method?: string;
    readonly source: BridgeAuthSource;
    readonly connectionLabel?: string;
    readonly warning?: string;
  };
  readonly sessions: {
    readonly tracked: number;
    readonly liveProcesses: number;
    readonly activeTurns: number;
    readonly maxConcurrentTurns: number;
    readonly queuedTurns: number;
  };
  readonly catalog: {
    readonly total: number;
    readonly deprecated: number;
  };
  readonly cachedQuota?: {
    readonly buckets: readonly AgyQuotaBucket[];
    readonly ageMs: number;
  };
  readonly bridges: {
    readonly codeMode:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | {
          readonly state: "enabled";
          readonly openCodeTools: readonly string[];
          readonly proxiedMcps: readonly string[];
          readonly connectedMcps: readonly string[];
          readonly activeExecutions: number;
          readonly workerNode?: string;
          readonly workerPath?: string;
        };
    readonly skills:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | { readonly state: "enabled"; readonly activeSessions: number };
    readonly worktrees:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | { readonly state: "enabled"; readonly tools: readonly string[]; readonly activeSessions: number };
    readonly subagents:
      | { readonly state: "disabled" }
      | { readonly state: "unavailable"; readonly warning: string }
      | {
          readonly state: "ready" | "running" | "disposed";
          readonly serverName: string;
          readonly activeRuns: number;
          readonly maxOutputBytes: number;
          readonly modelResolution: string;
        };
    readonly forwardedMcp: readonly string[];
    readonly quotaBridge: {
      readonly enabled: boolean;
      readonly active: boolean;
      readonly url?: string;
      readonly fallback: boolean;
    };
  };
  readonly session?: {
    readonly sessionID: string;
    readonly agent: string;
    readonly modelId?: string;
    readonly busy: boolean;
    readonly liveProcess: boolean;
    readonly acpSessionId?: string;
    readonly idleMs?: number;
    readonly cwd: string;
    readonly revertStaged: boolean;
    readonly lastError?: string;
    readonly skills?: { readonly state: "attached" | "detached" | "none"; readonly count: number };
    readonly subagentsOmittedReason?: "orchestrator" | "no eligible non-agy-client subagents";
    readonly contextUsed?: number;
    readonly contextSize?: number;
    readonly stepsSummary?: string;
    readonly permissionWaits: readonly { readonly tool: string; readonly durationText: string; readonly outcome: string }[];
  };
  readonly tosDisabled?: { readonly reason: string };
  readonly warnings: readonly { readonly category: string; readonly message: string }[];
  readonly cooldowns: readonly {
    readonly bucket: StatusCooldownBucket;
    readonly remainingSec: number;
    readonly reason: string;
    readonly kind?: QuotaErrorKind;
  }[];
}

type StatusBridgeKey = "codeMode" | "skills" | "worktrees" | "subagents" | "forwardedMcp";
const STATUS_BRIDGE_KEYS: readonly StatusBridgeKey[] = ["codeMode", "skills", "worktrees", "subagents", "forwardedMcp"];

type StatusFormatMode = "markdown" | "plain";

interface StatusAlertEntry {
  readonly prefix: "Account disabled" | "Cooldown" | "Warning";
  readonly tag: string;
  readonly subtag?: string;
  readonly body: string;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatAgeShort(ageMs: number): string {
  const clamped = Math.max(0, Math.floor(ageMs));
  if (clamped < 5_000) return "just now";
  if (clamped < 60_000) return `${Math.floor(clamped / 1_000)}s ago`;
  if (clamped < 3_600_000) return `${Math.floor(clamped / 60_000)}m ago`;
  if (clamped < 86_400_000) return `${Math.floor(clamped / 3_600_000)}h ago`;
  return `${Math.floor(clamped / 86_400_000)}d ago`;
}

function shortenStatusId(id: string, maxLen = 16): string {
  return id.length > maxLen ? `${id.slice(0, maxLen - 3)}...` : id;
}

function formatCachedQuotaSummary(cached?: AgyStatusSnapshot["cachedQuota"]): string | undefined {
  if (!cached || cached.buckets.length === 0) return undefined;
  const lowestByGroup = new Map<string, number>();
  for (const bucket of cached.buckets) {
    if (!Number.isFinite(bucket.percentRemaining)) continue;
    const label = shortenQuotaGroup(bucket.group, "Quota");
    const pct = Math.min(100, Math.max(0, Math.round(bucket.percentRemaining)));
    const prev = lowestByGroup.get(label);
    if (prev === undefined || pct < prev) lowestByGroup.set(label, pct);
  }
  if (lowestByGroup.size === 0) return undefined;
  const parts = [...lowestByGroup.entries()].map(([label, pct]) => `${label} ${pct}%`);
  return `${parts.join(", ")} (${formatAgeShort(cached.ageMs)})`;
}

function formatContextUsage(used: number, size?: number): string {
  if (typeof size === "number" && size > 0) {
    return `${used.toLocaleString("en-US")} / ${size.toLocaleString("en-US")} (${Math.round((used / size) * 100)}%)`;
  }
  return `${used.toLocaleString("en-US")} tokens`;
}

function formatSessionSkills(skills: NonNullable<NonNullable<AgyStatusSnapshot["session"]>["skills"]>): string {
  if (skills.state === "none") return "none";
  return `${skills.state} (${skills.count})`;
}

function formatSubagentsOmittedReason(
  reason: NonNullable<NonNullable<AgyStatusSnapshot["session"]>["subagentsOmittedReason"]>,
): string {
  return reason === "no eligible non-agy-client subagents" ? "no non-agy-client subagents configured" : reason;
}

function formatQuotaBridgeValue(info: AgyStatusSnapshot["bridges"]["quotaBridge"]): string {
  if (!info.enabled) return "disabled";
  if (info.active && info.url) return `active ${info.url}${info.fallback ? " (auto port fallback)" : ""}`;
  return "inactive";
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatAlignedRows(rows: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(12, ...rows.map(([label]) => label.length));
  return rows.map(([label, value]) => `${label.padEnd(width)}  ${value}`);
}

function formatAgyCliValue(snapshot: AgyStatusSnapshot): string {
  if (snapshot.agyBinaryError) return `error (${snapshot.agyBinaryError})`;
  if (snapshot.agyVersion) return `v${snapshot.agyVersion}`;
  if (snapshot.agyBinaryPath) return "found";
  return "not found";
}

function formatBridgeSummaryRow(
  bridge: StatusBridgeKey,
  snapshot: AgyStatusSnapshot,
  verbose: boolean,
): { readonly label: string; readonly status: string; readonly detail: string } {
  if (bridge === "codeMode") {
    const cm = snapshot.bridges.codeMode;
    if (cm.state === "disabled") return { label: "Code Mode", status: "disabled", detail: "none" };
    if (cm.state === "unavailable") return { label: "Code Mode", status: "unavailable", detail: cm.warning };
    const detail = verbose
      ? `opencode: ${cm.openCodeTools.join(", ") || "none"}; proxied: ${cm.proxiedMcps.join(", ") || "none"}; connected: ${cm.connectedMcps.length}; active runs: ${cm.activeExecutions}`
      : `${pluralize(cm.openCodeTools.length, "OpenCode tool")}, ${cm.proxiedMcps.length} proxied MCP, ${pluralize(cm.activeExecutions, "active run")}`;
    return { label: "Code Mode", status: "enabled", detail };
  }
  if (bridge === "skills") {
    const sk = snapshot.bridges.skills;
    if (sk.state === "disabled") return { label: "Skills", status: "disabled", detail: "none" };
    if (sk.state === "unavailable") return { label: "Skills", status: "unavailable", detail: sk.warning };
    return { label: "Skills", status: "enabled", detail: pluralize(sk.activeSessions, "active session") };
  }
  if (bridge === "worktrees") {
    const wt = snapshot.bridges.worktrees;
    if (wt.state === "disabled") return { label: "Worktrees", status: "disabled", detail: "none" };
    if (wt.state === "unavailable") return { label: "Worktrees", status: "unavailable", detail: wt.warning };
    if (wt.tools.length === 0) return { label: "Worktrees", status: "enabled", detail: "no host APIs available" };
    const detail = verbose
      ? `tools: ${wt.tools.join(", ")}; ${pluralize(wt.activeSessions, "active session")}`
      : `${pluralize(wt.tools.length, "tool")}, ${pluralize(wt.activeSessions, "active session")}`;
    return { label: "Worktrees", status: "enabled", detail };
  }
  if (bridge === "subagents") {
    const sa = snapshot.bridges.subagents;
    if (sa.state === "disabled") return { label: "Subagents", status: "disabled", detail: "none" };
    if (sa.state === "unavailable") return { label: "Subagents", status: "unavailable", detail: sa.warning };
    const detail = verbose
      ? `${sa.serverName}, ${pluralize(sa.activeRuns, "active run")}, max ${sa.maxOutputBytes} bytes`
      : pluralize(sa.activeRuns, "active run");
    return { label: "Subagents", status: sa.state, detail };
  }
  const forwarded = snapshot.bridges.forwardedMcp;
  return forwarded.length > 0
    ? { label: "Forwarded MCP", status: "enabled", detail: forwarded.join(", ") }
    : { label: "Forwarded MCP", status: "disabled", detail: "none" };
}

function collectStatusAlerts(snapshot: AgyStatusSnapshot): StatusAlertEntry[] {
  const alerts: StatusAlertEntry[] = [];
  if (snapshot.tosDisabled) {
    alerts.push({
      prefix: "Account disabled",
      tag: "tos",
      body: `${snapshot.tosDisabled.reason}. Switch credentials via /connect or reload after appeal.`,
    });
  }
  for (const c of snapshot.cooldowns) {
    alerts.push({
      prefix: "Cooldown",
      tag: c.bucket,
      ...(c.kind ? { subtag: c.kind } : {}),
      body: `${formatCooldownDuration(c.remainingSec)} remaining (${c.reason})`,
    });
  }
  if (snapshot.auth.warning) {
    alerts.push({ prefix: "Warning", tag: "auth", body: snapshot.auth.warning });
  }
  for (const w of snapshot.warnings) {
    alerts.push({ prefix: "Warning", tag: w.category, body: w.message });
  }
  return alerts;
}

function buildRuntimeRows(snapshot: AgyStatusSnapshot, mode: StatusFormatMode): Array<readonly [string, string]> {
  const authSource = `${snapshot.auth.source}${snapshot.auth.connectionLabel ? `: ${snapshot.auth.connectionLabel}` : ""}`;
  const authMethod = snapshot.auth.method ?? "cached agy login";
  const queuedSuffix = snapshot.sessions.queuedTurns > 0 ? `, ${snapshot.sessions.queuedTurns} queued` : "";
  const catalogValue =
    pluralize(snapshot.catalog.total, "model") +
    (snapshot.catalog.deprecated > 0 ? ` (${snapshot.catalog.deprecated} deprecated)` : "");
  const quotaLine = formatCachedQuotaSummary(snapshot.cachedQuota);

  if (mode === "markdown") {
    const sessionsValue =
      `${snapshot.sessions.tracked} tracked, ${pluralize(snapshot.sessions.liveProcesses, "live ACP process", "live ACP processes")}, ` +
      `${snapshot.sessions.activeTurns}/${snapshot.sessions.maxConcurrentTurns} active turns${queuedSuffix}`;
    return [
      ["Plugin", `\`${snapshot.pluginVersion}\``],
      ["agy CLI", snapshot.agyVersion ? `\`v${snapshot.agyVersion}\`` : formatAgyCliValue(snapshot)],
      ["Auth", `\`${authMethod}\` (source: ${authSource})`],
      ["Sessions", sessionsValue],
      ["Models", catalogValue],
      ...(quotaLine ? ([["Quota (cached)", quotaLine]] as const) : []),
    ];
  }

  const sessionsValue =
    `${snapshot.sessions.tracked} tracked, ${snapshot.sessions.liveProcesses} live ACP, ` +
    `${snapshot.sessions.activeTurns}/${snapshot.sessions.maxConcurrentTurns} turns${queuedSuffix}`;
  return [
    ["Plugin", snapshot.pluginVersion],
    ["agy CLI", formatAgyCliValue(snapshot)],
    ["Auth", `${authMethod} (${authSource})`],
    ["Sessions", sessionsValue],
    ["Models", catalogValue],
    ...(quotaLine ? ([["Quota", quotaLine]] as const) : []),
  ];
}

function buildSessionRows(
  s: NonNullable<AgyStatusSnapshot["session"]>,
  verbose: boolean,
  mode: StatusFormatMode,
): Array<readonly [string, string]> {
  const md = mode === "markdown";
  const acpId = s.acpSessionId ? (verbose ? s.acpSessionId : shortenStatusId(s.acpSessionId)) : undefined;
  const stateParts = [
    s.busy ? "running" : "idle",
    s.liveProcess
      ? `live ACP${acpId ? (md ? ` (\`${acpId}\`)` : ` (${acpId})`) : ""}`
      : md
        ? "no live ACP process"
        : "no live ACP",
    ...(!s.busy && s.idleMs !== undefined ? [md ? `last active ${formatAgeShort(s.idleMs)}` : formatAgeShort(s.idleMs)] : []),
  ];
  const rows: Array<readonly [string, string]> = [
    ...(md ? [] : ([["Session", s.sessionID]] as const)),
    ["State", stateParts.join(md ? " · " : ", ")],
    [md ? "Model / Agent" : "Model", md ? `\`${s.modelId ?? "unknown"}\` · \`${s.agent}\`` : `${s.modelId ?? "unknown"} (${s.agent})`],
  ];
  if (s.contextUsed !== undefined) rows.push(["Context", formatContextUsage(s.contextUsed, s.contextSize)]);
  if (s.skills) rows.push(["Skills", formatSessionSkills(s.skills)]);
  if (s.subagentsOmittedReason) {
    rows.push(["Subagents", `omitted (${formatSubagentsOmittedReason(s.subagentsOmittedReason)})`]);
  }
  if (s.stepsSummary) rows.push(["Steps", s.stepsSummary]);
  if (verbose) {
    rows.push(["Workspace", md ? `\`${s.cwd}\`` : s.cwd]);
    if (s.revertStaged) rows.push(["Revert", "staged"]);
    if (s.lastError) rows.push(["Last error", s.lastError]);
    if (s.permissionWaits.length > 0) {
      const waits = s.permissionWaits.map((w) => `${w.tool} ${w.durationText} (${w.outcome})`).join(", ");
      rows.push([md ? "Permission waits" : "Perm waits", waits]);
    }
  }
  return rows;
}

function buildDiagnosticRows(snapshot: AgyStatusSnapshot, mode: StatusFormatMode): Array<readonly [string, string]> {
  const md = mode === "markdown";
  const rows: Array<readonly [string, string]> = [
    [
      "agy binary",
      snapshot.agyBinaryError
        ? `error: ${snapshot.agyBinaryError}`
        : snapshot.agyBinaryPath
          ? md
            ? `\`${snapshot.agyBinaryPath}\``
            : snapshot.agyBinaryPath
          : "not found",
    ],
    ["ACP commands", snapshot.nativeCommandCount !== undefined ? `${snapshot.nativeCommandCount} discovered` : "not discovered yet"],
    ["Quota bridge", formatQuotaBridgeValue(snapshot.bridges.quotaBridge)],
  ];
  if (snapshot.bridges.codeMode.state === "enabled") {
    const cm = snapshot.bridges.codeMode;
    rows.push([
      md ? "Code Mode worker" : "Code worker",
      cm.workerNode && cm.workerPath
        ? md
          ? `\`${cm.workerNode}\` · \`${cm.workerPath}\``
          : `${cm.workerNode}; ${cm.workerPath}`
        : "not built yet",
    ]);
  }
  if (snapshot.bridges.subagents.state !== "disabled" && snapshot.bridges.subagents.state !== "unavailable") {
    rows.push([md ? "Subagent models" : "Subagents", snapshot.bridges.subagents.modelResolution]);
  }
  return rows;
}

/** Formats a structured bridge status snapshot as Markdown for the `/agy-status` chat command. */
export function formatStatusMarkdown(snapshot: AgyStatusSnapshot, options?: AgyStatusFormatOptions): string {
  const verbose = options?.verbose === true;
  const lines: string[] = ["## Antigravity Status", ""];

  const alerts = collectStatusAlerts(snapshot);
  if (alerts.length > 0) {
    lines.push(
      "> **Alerts**",
      ...alerts.map((a) => `> - ${a.prefix} (\`${a.tag}\`${a.subtag ? `, ${a.subtag}` : ""}): ${a.body}`),
      "",
    );
  }

  lines.push("| Runtime | Value |", "| --- | --- |");
  for (const [label, value] of buildRuntimeRows(snapshot, "markdown")) {
    lines.push(`| ${escapeMarkdownCell(label)} | ${escapeMarkdownCell(value)} |`);
  }

  if (snapshot.session) {
    lines.push("", `### Current Session (\`${snapshot.session.sessionID}\`)`);
    for (const [label, value] of buildSessionRows(snapshot.session, verbose, "markdown")) {
      lines.push(`- **${label}**: ${value}`);
    }
  }

  lines.push("", "### Bridges", "| Bridge | Status | Details |", "| --- | --- | --- |");
  for (const key of STATUS_BRIDGE_KEYS) {
    const row = formatBridgeSummaryRow(key, snapshot, verbose);
    lines.push(`| ${escapeMarkdownCell(row.label)} | ${escapeMarkdownCell(row.status)} | ${escapeMarkdownCell(row.detail)} |`);
  }

  if (verbose) {
    lines.push("", "### Diagnostics", "| Item | Value |", "| --- | --- |");
    for (const [label, value] of buildDiagnosticRows(snapshot, "markdown")) {
      lines.push(`| ${escapeMarkdownCell(label)} | ${escapeMarkdownCell(value)} |`);
    }
  }

  return scrubSecrets(lines.join("\n"));
}

/** Formats a structured bridge status snapshot as aligned plain text for TUI dialogs and plain callers. */
export function formatStatusPlain(snapshot: AgyStatusSnapshot, options?: AgyStatusFormatOptions): string {
  const verbose = options?.verbose === true;
  const sections: string[] = [];

  const alerts = collectStatusAlerts(snapshot);
  if (alerts.length > 0) {
    sections.push(
      [
        "Alerts",
        ...alerts.map((a) => `${a.prefix} [${a.tag}${a.subtag ? ` ${a.subtag}` : ""}]: ${a.body}`),
      ].join("\n"),
    );
  }

  sections.push(formatAlignedRows(buildRuntimeRows(snapshot, "plain")).join("\n"));

  if (snapshot.session) {
    sections.push(formatAlignedRows(buildSessionRows(snapshot.session, verbose, "plain")).join("\n"));
  }

  const bridgeRows: Array<readonly [string, string]> = STATUS_BRIDGE_KEYS.map((key) => {
    const row = formatBridgeSummaryRow(key, snapshot, verbose);
    const shortLabel = key === "forwardedMcp" ? "Forwarded" : row.label;
    const value = row.status === "disabled" && row.detail === "none" ? "disabled" : `${row.status} (${row.detail})`;
    return [shortLabel, value] as const;
  });
  sections.push(["Bridges", ...formatAlignedRows(bridgeRows)].join("\n"));

  if (verbose) {
    sections.push(["Diagnostics", ...formatAlignedRows(buildDiagnosticRows(snapshot, "plain"))].join("\n"));
  }

  return scrubSecrets(sections.join("\n\n"));
}

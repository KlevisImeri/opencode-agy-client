import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Schema } from "effect";
import { Host } from "@opencode/plugin/host";
import type { IconName } from "@opencode/plugin/gui";
import { Rpc } from "@opencode/plugin/rpc";
import { AGY_RPC_EVENT_TYPES } from "../src/rpc.js";
import {
  AGY_SETTINGS_PAGE_ID,
  AGY_SETTINGS_SEARCH_ENTRIES,
  GUI_PROVIDER_ID,
  applyMcpServerMode,
  buildComposerPillView,
  buildMcpServerRows,
  combineAbortSignals,
  formatGuiPillLabel,
  formatGuiQuotaRowDetail,
  formatQuotaBridgePortDescription,
  formatQuotaBridgeTokenDescription,
  isSameGuiQuotaRequest,
  isSameGuiServerConnection,
  parseQuotaResponse,
  parseStatusResponse,
  quotaIndicatorToSelectValue,
  quotaLevelToPillTone,
  resolveGuiQuotaRequest,
  resolveGuiRpcTarget,
  resolveGuiServerConnection,
  resolveGuiSessionDirectory,
  resolveGuiSettingsServerConnection,
  selectServerQuotaEntries,
  selectValueToQuotaIndicator,
} from "../src/gui-helpers.js";
import {
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  countSettingsOverrides,
  formatSettingsError,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  subscribeAgyRpcEvents,
  validateQuotaBridgePortInput,
  validateQuotaBridgeTokenInput,
  type QuotaEntryLike,
} from "../src/tui-helpers.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundlePath = path.join(repoRoot, "src", "gui-experimental.cjs");
const modulesPath = path.join(repoRoot, "node_modules", "@opencode", "plugin", "dist", "gui", "modules.js");

const SAMPLE_ENTRIES: readonly QuotaEntryLike[] = [
  {
    name: "gemini-3-pro",
    label: "Gemini 3 Pro",
    percentRemaining: 84.6,
    resetTimeIso: "2026-12-12T06:30:00.000Z",
  },
  {
    name: "claude-sonnet",
    label: "Claude / GPT",
    percentRemaining: 28,
    resetTimeIso: "2026-12-12T04:45:00.000Z",
  },
];

const NOW_MS = Date.parse("2026-12-12T04:15:00.000Z");

const BRAND_ICON = "opencode-agy-client:antigravity" as IconName;

describe("GUI pure helpers", () => {
  test("resolveGuiSessionDirectory prefers location.directory over session.directory", () => {
    expect(
      resolveGuiSessionDirectory({
        directory: "D:\\fallback",
        location: { directory: "D:\\worktree\\branch" },
      }),
    ).toBe("D:\\worktree\\branch");
    expect(resolveGuiSessionDirectory({ directory: "  D:\\repo  " })).toBe("D:\\repo");
    expect(resolveGuiSessionDirectory({ directory: "   " })).toBeUndefined();
    expect(resolveGuiSessionDirectory(undefined)).toBeUndefined();
  });

  test("resolveGuiServerConnection gates on server.connected === true and tracks client/data identity", () => {
    const fallbackClient = { tag: "fallback" } as any;
    const clientA = { tag: "clientA" } as any;
    const clientB = { tag: "clientB" } as any;
    const dataA = { on: () => () => {} };
    const dataB = { on: () => () => {} };

    const disconnectedServers = {
      get: (id: string) => (id === "sidecar" ? { id: "sidecar", connected: false, client: clientA, data: dataA } : undefined),
    };
    const session = {
      id: "ses_1",
      server: { id: "sidecar", connected: true, client: clientA, data: dataA },
    };

    // Live registry disconnected overrides stale session.server
    expect(resolveGuiServerConnection(session, disconnectedServers, fallbackClient)).toBeUndefined();

    const connectedServersA = {
      get: (id: string) => (id === "sidecar" ? { id: "sidecar", connected: true, client: clientA, data: dataA } : undefined),
    };
    const connectedServersB = {
      get: (id: string) => (id === "sidecar" ? { id: "sidecar", connected: true, client: clientB, data: dataB } : undefined),
    };

    const connA1 = resolveGuiServerConnection(session, connectedServersA, fallbackClient)!;
    const connA2 = resolveGuiServerConnection(session, connectedServersA, fallbackClient)!;
    const connB = resolveGuiServerConnection(session, connectedServersB, fallbackClient)!;

    expect(connA1.connected).toBe(true);
    expect(connA1.client).toBe(clientA);
    expect(isSameGuiServerConnection(connA1, connA2)).toBe(true);
    expect(isSameGuiServerConnection(connA1, connB)).toBe(false);
  });

  test("resolveGuiRpcTarget scopes client, sessionID, location, and signal", () => {
    const fallbackClient = { tag: "fallback" } as any;
    const remoteClient = { tag: "remote" } as any;
    const ac = new AbortController();

    const scoped = resolveGuiRpcTarget(
      {
        id: "ses_123",
        directory: "D:\\repo",
        location: { directory: "D:\\repo-wt" },
        server: { id: "ssh:dev", client: remoteClient },
      },
      fallbackClient,
      ac.signal,
    );
    expect(scoped.client).toBe(remoteClient);
    expect(scoped.serverId).toBe("ssh:dev");
    expect(scoped.sessionID).toBe("ses_123");
    expect(scoped.directory).toBe("D:\\repo-wt");
    expect(scoped.options).toEqual({
      location: { directory: "D:\\repo-wt" },
      signal: ac.signal,
    });

    const home = resolveGuiRpcTarget(undefined, fallbackClient);
    expect(home.client).toBe(fallbackClient);
    expect(home.serverId).toBe("default");
    expect(home.sessionID).toBeUndefined();
    expect(home.options).toBeUndefined();
  });

  test("resolveGuiQuotaRequest trims Windows paths and compares field by field", () => {
    const request = resolveGuiQuotaRequest("  sidecar  ", "C:\\Users\\dev\\proj  ", 3);
    expect(request).toEqual({
      serverId: "sidecar",
      directory: "C:\\Users\\dev\\proj",
      refreshTick: 3,
    });
    const defaulted = resolveGuiQuotaRequest(undefined, "   ", 0);
    expect(defaulted).toEqual({ serverId: "default", refreshTick: 0 });

    expect(isSameGuiQuotaRequest(request!, { ...request! })).toBe(true);
    expect(isSameGuiQuotaRequest(request!, { ...request!, refreshTick: 4 })).toBe(false);
    expect(isSameGuiQuotaRequest(request!, { ...request!, directory: "D:\\other" })).toBe(false);
    expect(isSameGuiQuotaRequest(request!, { serverId: "remote", directory: request!.directory, refreshTick: 3 })).toBe(
      false,
    );
    expect(isSameGuiQuotaRequest(defaulted!, { serverId: "default", refreshTick: 0 })).toBe(true);
  });

  test("selectServerQuotaEntries isolates servers and prefers newer timestamps across fetched, manual, and pushed", () => {
    const fetched = { serverId: "sidecar", entries: [SAMPLE_ENTRIES[0]], updatedAt: 100 };
    const manual = { serverId: "sidecar", entries: [SAMPLE_ENTRIES[1]], updatedAt: 200 };
    const pushed = { serverId: "sidecar", entries: SAMPLE_ENTRIES, updatedAt: 300 };
    const other = { serverId: "remote", entries: [SAMPLE_ENTRIES[1]], updatedAt: 999 };

    expect(selectServerQuotaEntries("sidecar", fetched, manual)).toEqual([SAMPLE_ENTRIES[1]]);
    expect(selectServerQuotaEntries("sidecar", fetched, manual, pushed)).toEqual(SAMPLE_ENTRIES);
    expect(selectServerQuotaEntries("sidecar", fetched, other)).toEqual([SAMPLE_ENTRIES[0]]);
    expect(selectServerQuotaEntries("unknown", fetched, manual, pushed)).toEqual([]);
  });

  test("parseStatusResponse and parseQuotaResponse handle summary, markdown, block, and malformed payloads", () => {
    expect(
      parseStatusResponse({
        summary: "Bridge ready",
        markdown: "## Status\n- Ready",
        block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active" },
      }),
    ).toEqual({
      summary: "Bridge ready",
      markdown: "## Status\n- Ready",
      block: { kind: "cooldown", untilMs: NOW_MS + 60_000, message: "Cooldown active" },
    });
    expect(parseStatusResponse({ summary: "Bridge ready" })).toEqual({ summary: "Bridge ready" });
    expect(parseStatusResponse({})).toEqual({ summary: "No Antigravity status summary returned." });

    const parsed = parseQuotaResponse({
      text: "Fallback",
      entries: [
        SAMPLE_ENTRIES[0],
        { name: "bad", label: "Bad", percentRemaining: Number.NaN },
        null,
      ],
    });
    expect(parsed.text).toBe("Fallback");
    expect(parsed.entries).toEqual([
      SAMPLE_ENTRIES[0],
      { name: "bad", label: "Bad", percentRemaining: Number.NaN },
    ]);
  });

  test("combineAbortSignals propagates abort from any source signal", () => {
    const a = new AbortController();
    const b = new AbortController();
    const combined = combineAbortSignals(a.signal, b.signal);
    expect(combined).toBeDefined();
    expect(combined!.aborted).toBe(false);
    b.abort();
    expect(combined!.aborted).toBe(true);
  });

  test("buildComposerPillView formats per-bucket rows, actions, and escalates cooldown/ToS alerts over stale quota", () => {
    const calls: string[] = [];
    const actions = {
      showStatus: () => calls.push("status"),
      showVerboseStatus: () => calls.push("verbose"),
      showQuota: () => calls.push("quota"),
      refreshSession: () => calls.push("refresh"),
    };

    expect(
      buildComposerPillView({
        providerID: "anthropic",
        modelID: "claude-sonnet-4-5",
        entries: SAMPLE_ENTRIES,
        loading: false,
        hasError: false,
        nowMs: NOW_MS,
        actions,
      }),
    ).toBeUndefined();

    const geminiView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
      actions,
    });
    expect(geminiView).toBeDefined();
    expect(geminiView!.label).toBe("AGY 85% · 2h15m");
    expect(geminiView!.icon).toBe("status");
    expect(geminiView!.tone).toBeUndefined();
    expect(geminiView!.title).toBe("Antigravity");
    expect(geminiView!.rows?.map((r) => r.id)).toEqual([
      "bucket-0",
      "bucket-1",
      "status",
      "status-verbose",
      "quota",
      "refresh",
    ]);
    // Per-bucket rows are read-only (no run handler) with neutral status icon and detail
    expect(geminiView!.rows?.[0]).toEqual({
      id: "bucket-0",
      label: "Gemini 3 Pro",
      icon: "status",
      detail: "85% · 2h15m",
    });
    expect(geminiView!.rows?.[1]).toEqual({
      id: "bucket-1",
      label: "Claude / GPT",
      icon: "status",
      detail: "28% · 30m",
    });
    expect(geminiView!.rows?.[4]?.detail).toBe("85% · 2h15m");
    for (const row of geminiView!.rows ?? []) {
      row.run?.();
    }
    expect(calls).toEqual(["status", "verbose", "quota", "refresh"]);

    // Cooldown alert overrides stale 85% green quota on capsule and prepends read-only alert row
    const cooldownView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: true,
      block: {
        kind: "cooldown",
        untilMs: NOW_MS + 5 * 60_000,
        message: "Antigravity global cooldown active (5m remaining).",
      },
      alert: "Antigravity global cooldown active (5m remaining).",
      nowMs: NOW_MS,
      actions,
    });
    expect(cooldownView!.label).toBe("AGY paused · 5m");
    expect(cooldownView!.tone).toBe("warning");
    expect(cooldownView!.icon).toBe("warning");
    expect(cooldownView!.rows?.[0]).toEqual({
      id: "alert",
      label: "Antigravity global cooldown active (5m remaining).",
      icon: "warning",
      tone: "warning",
      detail: "paused · 5m",
    });
    expect(cooldownView!.rows?.[0]?.run).toBeUndefined();
    expect(cooldownView!.rows?.find((r) => r.id === "quota")?.detail).toBe("paused · 5m");

    // ToS disable alert overrides stale 85% green quota with danger tone and ToS alert row
    const tosView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: true,
      block: {
        kind: "tos_disabled",
        message: "Antigravity access is disabled on this account for a Terms of Service violation.",
      },
      nowMs: NOW_MS,
      actions,
    });
    expect(tosView!.label).toBe("AGY disabled");
    expect(tosView!.tone).toBe("danger");
    expect(tosView!.icon).toBe("circle-exclamation");
    expect(tosView!.rows?.[0]).toEqual({
      id: "alert",
      label: "Antigravity access is disabled on this account for a Terms of Service violation.",
      icon: "circle-exclamation",
      tone: "danger",
      detail: "ToS",
    });
    expect(tosView!.rows?.find((r) => r.id === "quota")?.detail).toBe("disabled");

    // Expired cooldown does NOT mask quota
    const expiredCooldownView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      block: {
        kind: "cooldown",
        untilMs: NOW_MS - 1_000,
        message: "Old cooldown",
      },
      nowMs: NOW_MS,
      actions,
    });
    expect(expiredCooldownView!.label).toBe("AGY 85% · 2h15m");
    expect(expiredCooldownView!.tone).toBeUndefined();
    expect(expiredCooldownView!.icon).toBe("status");
    expect(expiredCooldownView!.rows?.some((r) => r.id === "alert")).toBe(false);

    const claudeView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "claude-sonnet-4-5",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
      actions,
    });
    expect(claudeView!.label).toBe("AGY 28% · 30m");
    expect(claudeView!.tone).toBeUndefined();
    expect(claudeView!.icon).toBe("status");

    const lowView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [{ name: "gemini", label: "Gemini", percentRemaining: 10 }],
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
      actions,
    });
    expect(lowView!.tone).toBeUndefined();
    expect(lowView!.icon).toBe("status");
    expect(quotaLevelToPillTone("ok")).toBeUndefined();
    expect(quotaLevelToPillTone("warn")).toBeUndefined();
    expect(quotaLevelToPillTone("low")).toBeUndefined();
    expect(
      formatGuiPillLabel({
        prefix: "AGY ",
        filled: "████░",
        empty: "░",
        pctText: " 80%",
        resetText: "",
        level: "ok",
      }),
    ).toBe("AGY 80%");
    expect(
      formatGuiQuotaRowDetail({
        prefix: "AGY ",
        filled: "████░",
        empty: "░",
        pctText: " 80%",
        resetText: " · 1h5m",
        level: "ok",
      }),
    ).toBe("80% · 1h5m");

    const loadingView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [],
      loading: true,
      hasError: false,
      actions,
    });
    expect(loadingView!.label).toBe("AGY …");
    expect(loadingView!.rows?.find((r) => r.id === "quota")?.detail).toBe("loading…");

    const errorView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [],
      loading: false,
      hasError: true,
      actions,
    });
    expect(errorView!.label).toBe("AGY");
    expect(errorView!.tone).toBe("warning");
    expect(errorView!.icon).toBe("warning");
    expect(errorView!.rows?.find((r) => r.id === "quota")?.detail).toBe("unavailable");

    const checkRowView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
      actions: { ...actions, checkForUpdates: () => {} },
    });
    expect(checkRowView!.rows?.find((r) => r.id === "update")).toMatchObject({
      id: "update",
      label: "Check for updates",
      icon: "download",
    });

    const updateAvailableView = buildComposerPillView({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      updateAvailable: true,
      nowMs: NOW_MS,
      actions: { ...actions, checkForUpdates: () => {} },
    });
    expect(updateAvailableView!.rows?.find((r) => r.id === "update")).toMatchObject({
      id: "update",
      label: "Update available",
      detail: "Install",
      icon: "download",
      tone: "success",
    });
  });

  test("buildComposerPillView includes the How colors work action only when showQuotaColors is supplied", () => {
    const showQuotaColors = () => {};
    const base = {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
    };
    const withoutColors = buildComposerPillView({
      ...base,
      actions: {
        showStatus: () => {},
        showVerboseStatus: () => {},
        showQuota: () => {},
        refreshSession: () => {},
      },
    });
    expect(withoutColors!.rows?.some((row) => row.id === "quota-colors")).toBe(false);

    const withColors = buildComposerPillView({
      ...base,
      actions: {
        showStatus: () => {},
        showVerboseStatus: () => {},
        showQuota: () => {},
        showQuotaColors,
        refreshSession: () => {},
      },
    });
    const rows = withColors!.rows ?? [];
    const quotaIndex = rows.findIndex((row) => row.id === "quota");
    expect(rows[quotaIndex + 1]).toEqual({
      id: "quota-colors",
      label: "How colors work",
      icon: "info",
      run: showQuotaColors,
    });
  });

  test("buildComposerPillView uses the declared icon for healthy and idle states while keeping alert semantics", () => {
    const actions = {
      showStatus: () => {},
      showVerboseStatus: () => {},
      showQuota: () => {},
      refreshSession: () => {},
    };
    const base = {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      nowMs: NOW_MS,
      actions,
    };

    const healthy = buildComposerPillView({
      ...base,
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(healthy!.icon).toBe(BRAND_ICON);
    expect(healthy!.tone).toBeUndefined();
    // Per-bucket rows stay neutral with status icons and no tone
    expect(healthy!.rows?.find((r) => r.id === "bucket-0")?.icon).toBe("status");
    expect(healthy!.rows?.find((r) => r.id === "bucket-1")?.icon).toBe("status");
    expect(healthy!.rows?.find((r) => r.id === "bucket-0")?.tone).toBeUndefined();
    expect(healthy!.rows?.find((r) => r.id === "bucket-1")?.tone).toBeUndefined();

    const fallback = buildComposerPillView({
      ...base,
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
    });
    expect(fallback!.icon).toBe("status");

    const loadingView = buildComposerPillView({
      ...base,
      entries: [],
      loading: true,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(loadingView!.icon).toBe(BRAND_ICON);

    const idleView = buildComposerPillView({
      ...base,
      entries: [],
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(idleView!.icon).toBe(BRAND_ICON);

    const warnView = buildComposerPillView({
      ...base,
      modelID: "claude-sonnet-4-5",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(warnView!.icon).toBe(BRAND_ICON);
    expect(warnView!.tone).toBeUndefined();

    const lowView = buildComposerPillView({
      ...base,
      entries: [{ name: "gemini", label: "Gemini", percentRemaining: 10 }],
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
    });
    expect(lowView!.icon).toBe(BRAND_ICON);
    expect(lowView!.tone).toBeUndefined();

    const errorView = buildComposerPillView({
      ...base,
      entries: [],
      loading: false,
      hasError: true,
      idleIcon: BRAND_ICON,
    });
    expect(errorView!.icon).toBe("warning");
    expect(errorView!.tone).toBe("warning");
  });

  test("settings search entries, quota indicator conversion, and override counting cover all settings", () => {
    const ids = AGY_SETTINGS_SEARCH_ENTRIES.map((entry) => entry.id);
    expect(ids[0]).toBe(AGY_SETTINGS_PAGE_ID);
    expect(ids).toEqual(
      expect.arrayContaining([
        "agy-gui-quota-pill",
        "agy-gui-commands",
        "agy-tui-quota-indicator",
        "agy-tui-sidebar",
        "agy-tui-commands",
        "agy-updates-auto-check",
        "agy-updates-check-now",
        "agy-bridge-code-mode",
        "agy-bridge-skills",
        "agy-bridge-worktrees",
        "agy-bridge-auth-method",
        "agy-codemode-mcp",
        "agy-mcp-forward-enabled",
        "agy-quota-bridge-enabled",
        "agy-quota-bridge-token",
        "agy-settings-reset",
      ]),
    );

    expect(quotaIndicatorToSelectValue("auto")).toBe("auto");
    expect(quotaIndicatorToSelectValue(true)).toBe("true");
    expect(quotaIndicatorToSelectValue(false)).toBe("false");
    expect(selectValueToQuotaIndicator("auto")).toBe("auto");
    expect(selectValueToQuotaIndicator("true")).toBe(true);
    expect(selectValueToQuotaIndicator("false")).toBe(false);
    expect(selectValueToQuotaIndicator("other")).toBe("auto");

    expect(countSettingsOverrides(undefined)).toBe(0);
    expect(countSettingsOverrides({})).toBe(0);
    expect(
      countSettingsOverrides({
        tui: { quotaIndicator: false, sidebar: true },
        gui: { quotaPill: false },
        updates: { autoCheck: false },
        codeMode: { enabled: true, mcpAllow: ["fs"] },
        skills: false,
        quotaBridge: { enabled: true, hasTokenOverride: true },
        authMethod: "oauth-personal",
        mcpForward: { enabled: true, deny: ["blocked"] },
      }),
    ).toBe(12);
  });

  test("buildMcpServerRows and applyMcpServerMode handle available, ineligible, and orphaned configured servers", () => {
    const available = [
      {
        name: "docs",
        type: "local" as const,
        status: "connected" as const,
        codeModeEligible: true,
        forwardEligible: true,
      },
      {
        name: "remote-api",
        type: "remote" as const,
        status: "connected" as const,
        codeModeEligible: false,
        forwardEligible: true,
      },
      {
        name: "excluded",
        type: "local" as const,
        status: "disabled" as const,
        disabled: true,
        codemode: false,
        codeModeEligible: false,
        forwardEligible: false,
      },
    ];

    const codeRows = buildMcpServerRows(available, ["docs", "stale-server"], ["excluded"], "codeMode");
    expect(codeRows).toEqual([
      {
        name: "docs",
        mode: "allow",
        available: true,
        eligible: true,
        description: "local · connected",
      },
      {
        name: "remote-api",
        mode: "default",
        available: true,
        eligible: false,
        description: "remote · connected · not eligible for Code Mode",
      },
      {
        name: "excluded",
        mode: "deny",
        available: true,
        eligible: false,
        description: "local · disabled · disabled in config · disabled by codemode: false",
      },
      {
        name: "stale-server",
        mode: "allow",
        available: false,
        eligible: false,
        description: "Configured in allow list (not currently in OpenCode MCP config)",
      },
    ]);

    const fwdRows = buildMcpServerRows(available, ["remote-api"], ["old-deny"], "mcpForward");
    expect(fwdRows.find((r) => r.name === "remote-api")).toMatchObject({
      mode: "allow",
      available: true,
      eligible: true,
    });
    expect(fwdRows.find((r) => r.name === "old-deny")).toMatchObject({
      mode: "deny",
      available: false,
      eligible: false,
    });

    expect(applyMcpServerMode(["docs", "stale-server"], ["excluded"], "docs", "deny")).toEqual({
      allow: ["stale-server"],
      deny: ["excluded", "docs"],
    });
    expect(applyMcpServerMode(["docs", "stale-server"], ["excluded"], "stale-server", "default")).toEqual({
      allow: ["docs"],
      deny: ["excluded"],
    });
    expect(applyMcpServerMode(["docs"], ["excluded"], "excluded", "allow")).toEqual({
      allow: ["docs", "excluded"],
      deny: [],
    });
  });

  test("quota bridge token helpers enforce 32-char minimum, masked descriptions, and structured errors", () => {
    expect(
      formatQuotaBridgeTokenDescription({
        configured: true,
        source: "env",
        readOnly: true,
        masked: "env1…9999",
      }),
    ).toContain("OPENCODE_AGY_QUOTA_BRIDGE_TOKEN (env1…9999)");

    expect(
      formatQuotaBridgeTokenDescription({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "abcd…wxyz",
      }),
    ).toContain("Saved token (abcd…wxyz)");

    expect(
      formatQuotaBridgeTokenDescription({
        configured: false,
        source: "none",
        readOnly: false,
      }),
    ).toContain("temporary per-session token");

    expect(formatQuotaBridgePortDescription({ port: 0, source: "default", readOnly: false })).toContain(
      "Automatic localhost port",
    );
    expect(formatQuotaBridgePortDescription({ port: 47921, source: "storage", readOnly: false })).toContain(
      "Fixed localhost port 47921",
    );
    expect(formatQuotaBridgePortDescription({ port: 47922, source: "env", readOnly: true })).toContain(
      "Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_PORT (47922)",
    );

    expect(validateQuotaBridgePortInput("")).toEqual({ ok: true, port: null });
    expect(validateQuotaBridgePortInput("0")).toEqual({ ok: true, port: null });
    expect(validateQuotaBridgePortInput("47921")).toEqual({ ok: true, port: 47921 });
    expect(validateQuotaBridgePortInput("65536").ok).toBe(false);
    expect(validateQuotaBridgePortInput("nope").ok).toBe(false);

    const shortCheck = validateQuotaBridgeTokenInput("too-short");
    expect(shortCheck.ok).toBe(false);
    if (!shortCheck.ok) {
      expect(shortCheck.message).toContain(String(QUOTA_BRIDGE_TOKEN_MIN_LENGTH));
    }

    const validToken = "a".repeat(QUOTA_BRIDGE_TOKEN_MIN_LENGTH);
    expect(validateQuotaBridgeTokenInput(validToken)).toEqual({
      ok: true,
      token: validToken,
    });
    expect(validateQuotaBridgeTokenInput(`  ${validToken}`).ok).toBe(false);
    expect(validateQuotaBridgeTokenInput(`${validToken}  `).ok).toBe(false);
    expect(validateQuotaBridgeTokenInput(" ".repeat(QUOTA_BRIDGE_TOKEN_MIN_LENGTH)).ok).toBe(false);

    expect(formatSettingsError({ data: { code: "token_env_locked" } })).toContain(
      "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
    );
    expect(formatSettingsError({ data: { code: "invalid_token", message: "Token too short." } })).toBe(
      "Token too short.",
    );
  });

  test("parseSettingsSnapshot, parseSettingsChangedEvent, subscribeAgyRpcEvents (settings_changed), and resolveGuiSettingsServerConnection", () => {
    const rawSnapshot = {
      effective: {
        tui: { quotaIndicator: "auto", sidebar: true, commands: true },
        gui: { quotaPill: true, commands: false },
        updates: { autoCheck: false },
        codeMode: { enabled: true, mcpAllow: ["docs"], mcpDeny: [] },
        skills: true,
        worktrees: false,
        quotaBridge: { enabled: true, port: 0 },
        authMethod: "oauth-personal",
        mcpForward: { enabled: true, allow: ["remote-api"], deny: [] },
      },
      overrides: { gui: { commands: false } },
      quotaBridgeToken: { configured: true, source: "storage", readOnly: false, masked: "abcd…1234" },
      quotaBridgePort: { port: 47921, source: "storage", readOnly: false },
      legacyOptionsNotice: "Plugin options in opencode.json(c) are no longer read.",
      availableMcpServers: [
        { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
      ],
      updatedAt: 123456,
    };

    const parsed = parseSettingsSnapshot(rawSnapshot);
    expect(parsed?.effective.gui.commands).toBe(false);
    expect(parsed?.effective.quotaBridge.port).toBe(0);
    expect(parsed?.quotaBridgeToken.masked).toBe("abcd…1234");
    expect(parsed?.quotaBridgePort).toEqual({ port: 47921, source: "storage", readOnly: false });
    expect(parsed?.legacyOptionsNotice).toContain("no longer read");
    expect(parseSettingsSnapshot({})).toBeUndefined();

    const parsedEvent = parseSettingsChangedEvent({
      ...rawSnapshot,
      requiresRefresh: true,
      changedKeys: ["skills"],
    });
    expect(parsedEvent?.requiresRefresh).toBe(true);
    expect(parsedEvent?.changedKeys).toEqual(["skills"]);

    const received: any[] = [];
    let onHandler: ((event: any) => void) | undefined;
    let disposed = 0;
    const stop = subscribeAgyRpcEvents(
      {
        on: (type: string, handler: (event: any) => void) => {
          if (type === AGY_RPC_EVENT_TYPES.settingsChanged) onHandler = handler;
          return () => {
            disposed += 1;
          };
        },
      },
      { onSettingsChanged: (evt) => received.push(evt) },
    );
    onHandler?.({
      type: AGY_RPC_EVENT_TYPES.settingsChanged,
      data: { ...rawSnapshot, requiresRefresh: false, changedKeys: ["gui.commands"] },
    });
    expect(received).toHaveLength(1);
    expect(received[0].changedKeys).toEqual(["gui.commands"]);
    stop();
    stop();
    expect(disposed).toBe(1);

    const fallbackClient = { tag: "fallback" } as any;
    const sidecarClient = { tag: "sidecar" } as any;
    const servers = {
      list: () => ["sidecar"],
      get: (id: string) =>
        id === "sidecar" ? { id: "sidecar", connected: true, client: sidecarClient } : undefined,
    };
    const conn = resolveGuiSettingsServerConnection(undefined, servers, fallbackClient);
    expect(conn?.serverId).toBe("sidecar");
    expect(conn?.client).toBe(sidecarClient);
  });
});

describe("GUI entrypoint bundle and runtime contract", () => {
  test("src/gui.ts declares the inline SVG Antigravity icon and wires it through ctx.icons", () => {
    const source = readFileSync(path.join(repoRoot, "src", "gui.ts"), "utf8");
    const iconBlock = source.match(/const AGY_ICON_SVG =([\s\S]*?);\r?\n/)?.[1] ?? "";
    expect(iconBlock).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(iconBlock).toContain('viewBox="0 0 16 16"');
    expect(iconBlock).toContain('fill="none"');
    expect(iconBlock).toContain('stroke="currentColor"');
    expect(iconBlock).toContain("stroke-width=");
    expect(iconBlock).not.toContain("<script");
    expect(iconBlock).not.toContain("id=");
    expect(source).toMatch(/icons:\s*\{\s*antigravity:\s*AGY_ICON_SVG,/);
    expect(source).toContain("const agyIcon = ctx.icons.antigravity;");
    expect(source).toContain("idleIcon: agyIcon");
    expect(source).toContain("icon: agyIcon");
    expect(source).not.toContain('icon: "sliders"');
  });

  test("Host.resolve discovers ./gui-experimental as a CommonJS bundle with only allowed externals including solid-js", async () => {
    const resolved = Host.resolve({ directory: repoRoot });
    expect(resolved.gui).toBeDefined();
    const resolvedPath = resolved.gui!.startsWith("file:") ? fileURLToPath(resolved.gui!) : path.resolve(resolved.gui!);
    expect(path.resolve(resolvedPath)).toBe(path.resolve(bundlePath));

    const { pluginSharedModules, pluginWindowModules } = await import(pathToFileURL(modulesPath).href);
    const allowed = new Set([...pluginSharedModules, ...pluginWindowModules]);
    const code = readFileSync(bundlePath, "utf8");
    const required = [...new Set([...code.matchAll(/\brequire\((["'])([^"']+)\1\)/g)].map((m) => m[2]))].sort();
    expect(required).toEqual(["@opencode/plugin/gui", "@opencode/plugin/rpc", "effect", "solid-js"]);
    for (const spec of required) {
      expect(allowed.has(spec)).toBe(true);
    }
  });

  test("bundle wires session_reset handling, block-transition toasts, and inline quota bridge validation", () => {
    const code = readFileSync(bundlePath, "utf8");
    expect(code).toContain("ACP session reset.");
    expect(code).toContain("Antigravity paused");
    expect(code).toContain("Antigravity resumed");
    expect(code).toContain("renderQuotaBridgeValidation");
    expect(code).toContain("props.message().trim()");
    expect(code).toMatch(/AGY_RPC_EVENT_TYPES\.sessionReset|session_reset/);
  });

  test("evaluated CJS bundle uses data stream, reconnect-aware createKeyed, in-memory quota push, block pausing, and scrollable modals with Copy", async () => {
    const code = readFileSync(bundlePath, "utf8");

    const CommandToken = { kind: "registry", id: "command" };
    const ComposerPillToken = { kind: "registry", id: "composer-pill" };

    type KeyedHook = {
      source: () => unknown;
      fn: (value: unknown) => void;
      otherwise?: () => void;
      equals?: (prev: unknown, next: unknown) => boolean;
      lastKey: unknown;
      hasKey: boolean;
    };
    type LatestHook = {
      source: () => unknown;
      fetch: (value: unknown, signal: AbortSignal) => Promise<unknown>;
      state: { latest: unknown; loading: boolean; error: unknown };
      controller?: AbortController;
      lastKey: unknown;
    };

    const keyedHooks: KeyedHook[] = [];
    const latestHooks: LatestHook[] = [];

    const mockGuiSdk = {
      Plugin: { define: (def: unknown) => def },
      Command: CommandToken,
      ComposerPill: ComposerPillToken,
      Store: {
        global: (_schema: unknown, initial: unknown) => ({ initial }),
      },
      createKeyed(
        source: () => unknown,
        fn: (value: unknown) => void,
        options?: { otherwise?: () => void; equals?: (prev: unknown, next: unknown) => boolean },
      ) {
        const hook: KeyedHook = {
          source,
          fn,
          otherwise: options?.otherwise,
          equals: options?.equals,
          lastKey: undefined,
          hasKey: false,
        };
        keyedHooks.push(hook);
      },
      createLatest(source: () => unknown, fetch: (value: unknown, signal: AbortSignal) => Promise<unknown>) {
        const state = { latest: undefined as unknown, loading: false, error: undefined as unknown };
        const hook: LatestHook = { source, fetch, state, lastKey: Symbol("init") };
        latestHooks.push(hook);
        return state;
      },
    };

    async function flushReactive(): Promise<void> {
      for (const hook of keyedHooks) {
        const next = hook.source();
        const isActive = next !== undefined && next !== null && next !== false;
        if (!isActive) {
          if (hook.hasKey) {
            hook.hasKey = false;
            hook.lastKey = undefined;
            hook.otherwise?.();
          }
          continue;
        }
        if (hook.hasKey && (hook.lastKey === next || hook.equals?.(hook.lastKey, next))) {
          continue;
        }
        hook.hasKey = true;
        hook.lastKey = next;
        hook.fn(next);
      }
      for (const hook of latestHooks) {
        const next = hook.source();
        if (next === hook.lastKey) continue;
        hook.lastKey = next;
        hook.controller?.abort();
        if (next === undefined || next === null || next === false) {
          hook.state.loading = false;
          hook.state.error = undefined;
          continue;
        }
        const controller = new AbortController();
        hook.controller = controller;
        hook.state.loading = true;
        hook.state.error = undefined;
        try {
          const result = await hook.fetch(next, controller.signal);
          if (!controller.signal.aborted) {
            hook.state.latest = result;
            hook.state.loading = false;
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            hook.state.error = err;
            hook.state.loading = false;
          }
        }
      }
    }

    const fakeModule = { exports: {} as Record<string, any> };
    const fakeRequire = (id: string) => {
      if (id === "@opencode/plugin/gui") return mockGuiSdk;
      if (id === "@opencode/plugin/rpc") return { Rpc };
      if (id === "effect") return { Schema };
      if (id === "solid-js") {
        return {
          createComponent: (Comp: (props: any) => any, props: any) => Comp(props),
        };
      }
      throw new Error(`Unexpected require in GUI bundle: ${id}`);
    };
    new Function("require", "exports", "module", code)(fakeRequire, fakeModule.exports, fakeModule);

    const pluginDef = fakeModule.exports.default;
    expect(typeof pluginDef?.setup).toBe("function");
    expect(pluginDef.icons?.antigravity).toMatch(/^<svg[^>]*viewBox="0 0 16 16"[^>]*>/);
    expect(pluginDef.icons.antigravity).toContain('stroke="currentColor"');
    expect(pluginDef.icons.antigravity).toContain('fill="none"');

    const rpcCalls: Array<{ server: string; method: string; input: unknown; options: unknown }> = [];
    let legacyEventsOnCalls = 0;

    function makeMockData() {
      const listeners = new Map<string, Set<(event: any) => void>>();
      let unsubCount = 0;
      return {
        listeners,
        get unsubCount() {
          return unsubCount;
        },
        emit(type: string, event: any) {
          for (const handler of listeners.get(type) ?? []) {
            handler(event);
          }
        },
        on(type: string, handler: (event: any) => void) {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(handler);
          return () => {
            unsubCount += 1;
            set?.delete(handler);
          };
        },
      };
    }

    function makeMockClient(server: string, options?: { failQuota?: unknown; statusBlock?: unknown }) {
      return {
        plugin: {
          list: async (input?: unknown) => {
            pluginCalls.push({ server, method: "list", input });
            return {
              data: [
                {
                  id: "opencode-agy-client",
                  source: {
                    type: "package",
                    target: "opencode-agy-client@latest",
                    version: "0.7.1",
                    ...(pluginOutdated ? { outdated: true } : {}),
                  },
                },
              ],
            };
          },
          check: async (input?: unknown) => {
            pluginCalls.push({ server, method: "check", input });
            return {
              data: [
                {
                  id: "opencode-agy-client",
                  source: {
                    type: "package",
                    target: "opencode-agy-client@latest",
                    version: "0.7.1",
                    ...(pluginOutdated ? { outdated: true } : {}),
                  },
                },
              ],
            };
          },
          update: async (input: unknown) => {
            pluginCalls.push({ server, method: "update", input });
          },
        },
        rpc: () => ({
          status: async (input: unknown, callOptions: unknown) => {
            rpcCalls.push({ server, method: "status", input, options: callOptions });
            const verbose = Boolean((input as any)?.verbose);
            return {
              summary: `Status for ${server} (verbose=${verbose})`,
              markdown: `## Status for ${server}\n- verbose: \`${verbose}\``,
              ...(options?.statusBlock ? { block: options.statusBlock } : { block: { kind: "none" } }),
            };
          },
          quota: async (input: unknown, callOptions: unknown) => {
            rpcCalls.push({ server, method: "quota", input, options: callOptions });
            if (options?.failQuota) throw options.failQuota;
            return { text: "Quota text", entries: SAMPLE_ENTRIES };
          },
          reset: async (input: unknown, callOptions: unknown) => {
            rpcCalls.push({ server, method: "reset", input, options: callOptions });
            return { reset: true, sessionID: (input as any).sessionID };
          },
          events: {
            on: () => {
              legacyEventsOnCalls += 1;
              return () => {};
            },
          },
        }),
      };
    }

    let pluginOutdated = false;
    const pluginCalls: Array<{ server: string; method: string; input: unknown }> = [];
    const sidecarData = makeMockData();
    const remoteData = makeMockData();
    const sidecarClient = makeMockClient("sidecar");
    const remoteClient = makeMockClient("remote");

    let remoteConnected = true;
    let liveRemoteClient = remoteClient;
    let liveRemoteData = remoteData;

    let currentModel: { providerID: string; modelID: string } | undefined = {
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
    };
    let currentSession: any = {
      id: "ses_gui_1",
      key: "remote\nses_gui_1",
      directory: "D:\\remote\\repo",
      location: { directory: "D:\\remote\\wt" },
      server: { id: "remote", connected: true, client: remoteClient, data: remoteData },
    };
    const currentScreen = {
      composer: {
        model: () => currentModel,
      },
    };

    const commands: any[] = [];
    const pills: any[] = [];
    const alerts: any[] = [];
    const openedDialogs: Array<{ tree: any; closed: boolean }> = [];
    const copiedTexts: string[] = [];
    const toasts: any[] = [];
    const memoryStores = new Map<string, any>();
    const pluginAbort = new AbortController();

    const confirmCalls: any[] = [];
    let confirmResult = true;
    const updatePrefsValue = { autoCheck: false, lastCheckedAt: 0 };
    const ctx = {
      id: "opencode-agy-client",
      options: {},
      signal: pluginAbort.signal,
      client: sidecarClient,
      icons: { antigravity: BRAND_ICON },
      stores: {
        updatePrefs: {
          get value() {
            return updatePrefsValue;
          },
          ready: () => true,
          update: (mutate: (draft: any) => void) => {
            mutate(updatePrefsValue);
          },
          set: (next: any) => {
            Object.assign(updatePrefsValue, next);
          },
        },
      },
      sessions: { current: () => currentSession, list: () => (currentSession ? [currentSession] : []) },
      screen: { current: () => (currentSession ? currentScreen : undefined) },
      servers: {
        list: () => ["sidecar", "remote"],
        get: (id: string) =>
          id === "remote"
            ? { id: "remote", connected: remoteConnected, client: liveRemoteClient, data: liveRemoteData }
            : id === "sidecar"
              ? { id: "sidecar", connected: true, client: sidecarClient, data: sidecarData }
              : undefined,
      },
      storage: {
        memory: (key: string, { initial }: { initial: any }) => {
          if (!memoryStores.has(key)) memoryStores.set(key, structuredClone(initial));
          const store = memoryStores.get(key);
          return [store, (mutate: (draft: any) => void) => mutate(store)] as const;
        },
      },
      system: {
        copy: async (text: string) => {
          copiedTexts.push(text);
        },
      },
      ui: {
        Dialog: (props: any) => ({
          kind: "Dialog",
          title: props.title,
          size: props.size,
          children: props.children,
          footer: props.footer,
        }),
        Markdown: (props: any) => ({ kind: "Markdown", text: props.text }),
        Code: (props: any) => ({ kind: "Code", content: props.content, language: props.language }),
        Button: (props: any) => ({
          kind: "Button",
          variant: props.variant,
          icon: props.icon,
          autofocus: props.autofocus,
          children: props.children,
          onClick: props.onClick,
        }),
      },
      dialogs: {
        open: (render: (handle: { close: () => void }) => any) => {
          const entry = { tree: undefined as any, closed: false };
          const handle = {
            close: () => {
              entry.closed = true;
            },
          };
          entry.tree = render(handle);
          openedDialogs.push(entry);
          return handle;
        },
        alert: async (opts: unknown) => {
          alerts.push(opts);
        },
        confirm: async (opts: unknown) => {
          confirmCalls.push(opts);
          return confirmResult;
        },
      },
      toast: {
        show: (opts: unknown) => {
          toasts.push(opts);
          return { dismiss: () => {} };
        },
      },
      add: (registry: any, item: any) => {
        if (registry === CommandToken) commands.push(item);
        if (registry === ComposerPillToken) pills.push(item);
        return () => {};
      },
    };

    const cleanup = pluginDef.setup(ctx);
    // setup MUST be synchronous (never return a Promise / thenable)
    expect(cleanup === undefined || typeof cleanup === "function").toBe(true);
    expect(typeof (cleanup as any)?.then).not.toBe("function");

    const readCommand = (item: any) => (typeof item === "function" ? item() : item);

    expect(commands.map((c) => readCommand(c).title)).toEqual([
      "Antigravity: Show status",
      "Antigravity: Show verbose status",
      "Antigravity: Show quota",
      "Antigravity: Refresh ACP session",
      "Antigravity: Check for updates",
      "Antigravity: Automatic update checks (Off)",
    ]);
    expect(pills.length).toBe(1);

    // Trigger reactive createLatest + createKeyed
    await flushReactive();
    expect(rpcCalls.filter((c) => c.server === "remote" && c.method === "quota")).toHaveLength(1);
    // Must NEVER open raw rpc.events.on; must use shared server.data stream
    expect(legacyEventsOnCalls).toBe(0);
    expect(remoteData.listeners.has(AGY_RPC_EVENT_TYPES.quotaUpdated)).toBe(true);
    expect(remoteData.listeners.has(AGY_RPC_EVENT_TYPES.stateChanged)).toBe(true);

    // Server-pushed quota_updated updates pill in-memory with ZERO echo rpc.quota() calls
    const quotaCallsBeforePush = rpcCalls.filter((c) => c.method === "quota").length;
    remoteData.emit(AGY_RPC_EVENT_TYPES.quotaUpdated, {
      type: AGY_RPC_EVENT_TYPES.quotaUpdated,
      data: {
        count: 1,
        text: "Gemini 3 Pro: 62%",
        entries: [{ name: "gemini-3-pro", label: "Gemini 3 Pro", percentRemaining: 62 }],
        updatedAt: Date.now() + 10_000,
      },
    });
    await flushReactive();
    expect(rpcCalls.filter((c) => c.method === "quota").length).toBe(quotaCallsBeforePush);

    const pillAfterPush = pills[0].show({ session: currentSession, screen: currentScreen });
    expect(pillAfterPush.label).toBe("AGY 62%");
    expect(pillAfterPush.icon).toBe(BRAND_ICON);
    expect(pillAfterPush.rows.some((r: any) => r.id === "bucket-0" && r.label === "Gemini 3 Pro" && r.detail === "62%")).toBe(true);

    // state_changed ToS block immediately overrides cached 62% pill and pauses quota polling
    remoteData.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "tos_disabled", message: "Antigravity disabled for ToS violation." },
    });
    await flushReactive();
    const pillWhileTos = pills[0].show({ session: currentSession, screen: currentScreen });
    expect(pillWhileTos.label).toBe("AGY disabled");
    expect(pillWhileTos.tone).toBe("danger");
    expect(pillWhileTos.icon).toBe("circle-exclamation");
    expect(pillWhileTos.rows[0].id).toBe("alert");
    expect(pillWhileTos.rows[0].detail).toBe("ToS");

    // A blocked transition toasts once (ToS disables escalate to an error toast); repeating it stays silent
    expect(toasts.filter((t) => t.title === "Antigravity paused")).toHaveLength(1);
    expect(toasts.at(-1)).toMatchObject({ title: "Antigravity paused", variant: "error" });
    remoteData.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "tos_disabled", message: "Antigravity disabled for ToS violation." },
    });
    await flushReactive();
    expect(toasts.filter((t) => t.title === "Antigravity paused")).toHaveLength(1);

    // Clearing state_changed resumes and triggers one fresh quota fetch
    const quotaCallsBeforeClear = rpcCalls.filter((c) => c.method === "quota").length;
    remoteData.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "none" },
    });
    await flushReactive();
    expect(rpcCalls.filter((c) => c.method === "quota").length).toBe(quotaCallsBeforeClear + 1);
    expect(toasts.filter((t) => t.title === "Antigravity resumed")).toHaveLength(1);
    expect(toasts.at(-1)).toMatchObject({ title: "Antigravity resumed", variant: "success" });

    // session_reset clears cached block/quota state for the reset session and toasts once
    expect(remoteData.listeners.has(AGY_RPC_EVENT_TYPES.sessionReset)).toBe(true);
    remoteData.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "cooldown", untilMs: Date.now() + 120_000, message: "cooldown active" },
    });
    await flushReactive();
    expect(memoryStores.get("agy-quota-state-v2").blocks.remote).toEqual({
      kind: "cooldown",
      untilMs: expect.any(Number),
      message: "cooldown active",
    });
    const toastsBeforeReset = toasts.length;
    remoteData.emit(AGY_RPC_EVENT_TYPES.sessionReset, {
      type: AGY_RPC_EVENT_TYPES.sessionReset,
      data: { sessionID: "ses_gui_1" },
    });
    await flushReactive();
    expect(toasts.length).toBe(toastsBeforeReset + 1);
    expect(toasts.at(-1)).toEqual({
      title: "Antigravity",
      description: "ACP session reset.",
      variant: "default",
    });
    expect(memoryStores.get("agy-quota-state-v2").blocks.remote).toBeUndefined();
    expect(memoryStores.get("agy-quota-state-v2").alerts.remote).toBeUndefined();

    // A ToS disable latch survives a session reset because it belongs to the account, not the session
    remoteData.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "tos_disabled", message: "disabled for ToS" },
    });
    await flushReactive();
    remoteData.emit(AGY_RPC_EVENT_TYPES.sessionReset, {
      type: AGY_RPC_EVENT_TYPES.sessionReset,
      data: { sessionID: "ses_gui_1" },
    });
    await flushReactive();
    expect(memoryStores.get("agy-quota-state-v2").blocks.remote).toEqual({
      kind: "tos_disabled",
      message: "disabled for ToS",
    });

    // Disconnecting server tears down subscriptions; reconnecting with a new client re-subscribes & refetches
    const unsubBeforeDisconnect = remoteData.unsubCount;
    remoteConnected = false;
    await flushReactive();
    expect(remoteData.unsubCount).toBeGreaterThan(unsubBeforeDisconnect);

    const quotaCallsWhileDisconnected = rpcCalls.filter((c) => c.method === "quota").length;
    const remoteClient2 = makeMockClient("remote-v2");
    const remoteData2 = makeMockData();
    liveRemoteClient = remoteClient2;
    liveRemoteData = remoteData2;
    remoteConnected = true;
    await flushReactive();
    // Flush once more after syncServerAfterReconnect resolves status()
    await Promise.resolve();
    await flushReactive();
    expect(remoteData2.listeners.has(AGY_RPC_EVENT_TYPES.quotaUpdated)).toBe(true);
    expect(rpcCalls.filter((c) => c.server === "remote-v2" && c.method === "quota").length).toBeGreaterThanOrEqual(1);
    expect(rpcCalls.filter((c) => c.method === "quota").length).toBeGreaterThan(quotaCallsWhileDisconnected);

    // Restore remoteClient for command assertions
    liveRemoteClient = remoteClient;
    liveRemoteData = remoteData;

    // Switching to non-agy model hides pill and tears down subscription
    currentModel = { providerID: "openai", modelID: "gpt-5" };
    expect(pills[0].show({ session: currentSession, screen: currentScreen })).toBeUndefined();
    await flushReactive();

    // Run all 4 registered commands and verify scrollable Dialog + Markdown / Code + Copy + Close
    currentModel = { providerID: GUI_PROVIDER_ID, modelID: "gemini-3-pro" };
    await commands[0].run();
    await commands[1].run();
    await commands[2].run();
    await commands[3].run();

    expect(alerts).toEqual([]);
    expect(openedDialogs).toHaveLength(3);

    // Normal status modal: large + Markdown + Copy + Close
    const statusModal = openedDialogs[0]!;
    expect(statusModal.tree.kind).toBe("Dialog");
    expect(statusModal.tree.title).toBe("Antigravity Status");
    expect(statusModal.tree.size).toBe("large");
    expect(statusModal.tree.children).toEqual({
      kind: "Markdown",
      text: "## Status for remote\n- verbose: `false`",
    });
    expect(statusModal.tree.footer.map((b: any) => b.children)).toEqual(["Copy", "Close"]);
    statusModal.tree.footer[0].onClick();
    await Promise.resolve();
    expect(copiedTexts[0]).toBe("## Status for remote\n- verbose: `false`");
    statusModal.tree.footer[1].onClick();
    expect(statusModal.closed).toBe(true);

    // Verbose status modal: x-large + Markdown
    expect(openedDialogs[1]!.tree.title).toBe("Antigravity Status (Verbose)");
    expect(openedDialogs[1]!.tree.size).toBe("x-large");
    expect(openedDialogs[1]!.tree.children.kind).toBe("Markdown");

    // Quota modal: large + Code (aligned monospace bars) + Copy + Close
    const quotaModal = openedDialogs[2]!;
    expect(quotaModal.tree.title).toBe("Antigravity Quota");
    expect(quotaModal.tree.size).toBe("large");
    expect(quotaModal.tree.children.kind).toBe("Code");
    expect(quotaModal.tree.children.language).toBe("text");
    expect(quotaModal.tree.children.content).toContain("Gemini 3 Pro");
    quotaModal.tree.footer[0].onClick();
    await Promise.resolve();
    expect(copiedTexts[1]).toContain("Gemini 3 Pro");

    expect(toasts.some((t) => t.title === "Antigravity ACP session refreshed" && t.variant === "success")).toBe(true);

    const statusCall = rpcCalls.find((c) => c.server === "remote" && c.method === "status" && (c.input as any)?.sessionID);
    expect(statusCall?.input).toEqual({ sessionID: "ses_gui_1" });
    expect((statusCall?.options as any)?.location).toEqual({ directory: "D:\\remote\\wt" });
    expect((statusCall?.options as any)?.signal).toBe(pluginAbort.signal);

    // Refresh with no active session warns instead of calling reset
    currentSession = undefined;
    await commands[3].run();
    expect(toasts.some((t) => t.description?.includes("Open a session first") && t.icon === "warning")).toBe(true);

    // Status on Home falls back to ctx.client (sidecar)
    await commands[0].run();
    expect(openedDialogs[3]!.tree.children.text).toBe("## Status for sidecar\n- verbose: `false`");

    // Structured quota_failed error records cooldown block and displays error toast
    const failingClient = makeMockClient("failing", {
      failQuota: {
        type: "quota_failed",
        message: "quota cooldown active",
        data: { kind: "cooldown", untilMs: Date.now() + 120_000, message: "quota cooldown active" },
      },
    });
    currentSession = {
      id: "ses_fail_1",
      key: "failing\nses_fail_1",
      directory: "D:\\failing\\repo",
      location: { directory: "D:\\failing\\repo" },
      server: { id: "failing", connected: true, client: failingClient },
    };
    const toastCountBeforeErr = toasts.length;
    await commands[2].run();
    expect(toasts.length).toBe(toastCountBeforeErr + 1);
    expect(toasts[toastCountBeforeErr]).toEqual({
      title: "Antigravity Quota",
      description: "quota cooldown active",
      variant: "error",
    });
    const failingPill = pills[0].show({ session: currentSession, screen: currentScreen });
    expect(failingPill.label).toContain("AGY paused");
    expect(failingPill.tone).toBe("warning");

    // Aborted plugin signal suppresses error toasts
    pluginAbort.abort();
    await commands[2].run();
    expect(toasts.length).toBe(toastCountBeforeErr + 1);

    // Cleanup tears down any active timer/subscription cleanly
    if (typeof cleanup === "function") cleanup();

    // Update commands: up-to-date, outdated + confirm + update, local install, and auto-check toggle
    const updateAbort = new AbortController();
    const updateToasts: any[] = [];
    const updateConfirms: any[] = [];
    const updateCommands: any[] = [];
    const updatePills: any[] = [];
    const updateClientCalls: Array<{ method: string; input: unknown }> = [];
    const updatePrefsState = { autoCheck: false, lastCheckedAt: 0 };
    let mockInstallMode: "package-current" | "package-outdated" | "local" = "package-current";
    let mockConfirmAnswer = true;

    const updatePluginClient = {
      plugin: {
        list: async (input?: unknown) => {
          updateClientCalls.push({ method: "list", input });
          if (mockInstallMode === "local") {
            return {
              data: [
                {
                  id: "opencode-agy-client",
                  source: { type: "local", path: "D:\\dev\\opencode-agy-client" },
                },
              ],
            };
          }
          return {
            data: [
              {
                id: "opencode-agy-client",
                source: {
                  type: "package",
                  target: "opencode-agy-client@latest",
                  version: "0.7.1",
                  ...(mockInstallMode === "package-outdated" ? { outdated: true } : {}),
                },
              },
            ],
          };
        },
        check: async (input?: unknown) => {
          updateClientCalls.push({ method: "check", input });
          return {
            data: [
              {
                id: "opencode-agy-client",
                source: {
                  type: "package",
                  target: "opencode-agy-client@latest",
                  version: "0.7.1",
                  ...(mockInstallMode === "package-outdated" ? { outdated: true } : {}),
                },
              },
            ],
          };
        },
        update: async (input: unknown) => {
          updateClientCalls.push({ method: "update", input });
        },
      },
      rpc: () => ({
        updateSettings: async () => ({}),
      }),
    };

    const updateCtx = {
      ...ctx,
      signal: updateAbort.signal,
      client: updateClientCalls ? updatePluginClient : sidecarClient,
      sessions: { current: () => undefined, list: () => [] },
      screen: { current: () => undefined },
      servers: {
        list: () => ["update-server"],
        get: (id: string) =>
          id === "update-server" ? { id: "update-server", connected: true, client: updatePluginClient } : undefined,
      },
      stores: {
        updatePrefs: {
          get value() {
            return updatePrefsState;
          },
          ready: () => true,
          update: (mutate: (draft: any) => void) => {
            mutate(updatePrefsState);
          },
          set: (next: any) => {
            Object.assign(updatePrefsState, next);
          },
        },
      },
      dialogs: {
        ...ctx.dialogs,
        confirm: async (opts: unknown) => {
          updateConfirms.push(opts);
          return mockConfirmAnswer;
        },
      },
      toast: {
        show: (opts: unknown) => {
          updateToasts.push(opts);
          return { dismiss: () => {} };
        },
      },
      add: (registry: any, item: any) => {
        if (registry === CommandToken) updateCommands.push(item);
        if (registry === ComposerPillToken) updatePills.push(item);
        return () => {};
      },
    };

    const updateCleanup = pluginDef.setup(updateCtx);
    const checkCmd = updateCommands.map(readCommand).find((c: any) => c.id === "update.check");
    const autoCmd = updateCommands.find((c: any) => readCommand(c).id === "update.auto");
    expect(readCommand(autoCmd).title).toBe("Antigravity: Automatic update checks (Off)");

    // 1. Toggle automatic update checks on and off
    readCommand(autoCmd).run();
    expect(updatePrefsState.autoCheck).toBe(true);
    expect(readCommand(autoCmd).title).toBe("Antigravity: Automatic update checks (On)");
    readCommand(autoCmd).run();
    expect(updatePrefsState.autoCheck).toBe(false);

    // 2. Manual check when up to date
    await checkCmd.run();
    expect(updateClientCalls.map((c) => c.method)).toEqual(["list", "check"]);
    expect(updatePrefsState.lastCheckedAt).toBeGreaterThan(0);
    expect(updateToasts.at(-1)).toMatchObject({
      title: "Antigravity Updates",
      description: "opencode-agy-client is up to date (0.7.1).",
    });

    // 3. Manual check when outdated -> confirm -> installs via plugin.update
    mockInstallMode = "package-outdated";
    await checkCmd.run();
    expect(updateConfirms).toHaveLength(1);
    expect(updateClientCalls.map((c) => c.method)).toEqual(["list", "check", "list", "check", "update"]);
    expect(updateClientCalls.at(-1)?.input).toEqual({ targets: ["opencode-agy-client@latest"] });
    expect(updateToasts.at(-1)).toMatchObject({
      title: "Antigravity Updated",
      variant: "success",
    });

    // 4. Local install skips check/update cleanly
    mockInstallMode = "local";
    const callsBeforeLocal = updateClientCalls.length;
    await checkCmd.run();
    expect(updateClientCalls.slice(callsBeforeLocal).map((c) => c.method)).toEqual(["list"]);
    expect(updateToasts.at(-1)?.description).toContain("loaded from a local path");

    // 5. Background auto-check on setup shows toast with Install action when outdated
    mockInstallMode = "package-outdated";
    const bgAbort = new AbortController();
    const bgToasts: any[] = [];
    const bgPrefsState = { autoCheck: true, lastCheckedAt: 0 };
    const bgCleanup = pluginDef.setup({
      ...updateCtx,
      signal: bgAbort.signal,
      stores: {
        updatePrefs: {
          get value() {
            return bgPrefsState;
          },
          ready: () => true,
          update: (mutate: (draft: any) => void) => {
            mutate(bgPrefsState);
          },
          set: (next: any) => {
            Object.assign(bgPrefsState, next);
          },
        },
      },
      toast: {
        show: (opts: unknown) => {
          bgToasts.push(opts);
          return { dismiss: () => {} };
        },
      },
      add: () => () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 1650));
    expect(bgToasts.some((t) => t.title === "Antigravity Update Available" && t.actions?.[0]?.label === "Install update")).toBe(
      true,
    );
    expect(bgPrefsState.lastCheckedAt).toBeGreaterThan(0);

    bgAbort.abort();
    if (typeof bgCleanup === "function") bgCleanup();
    updateAbort.abort();
    if (typeof updateCleanup === "function") updateCleanup();

    // 6. A late quota reply must not clear a newer cooldown block (monotonic sequence guard)
    const seqAbort = new AbortController();
    const seqData = makeMockData();
    const seqToasts: any[] = [];
    const seqCommands: any[] = [];
    const seqPills: any[] = [];
    const seqMemory = new Map<string, any>();
    let seqRelease: () => void = () => {};
    let seqGate: Promise<void> | undefined;
    const seqError = {
      type: "quota_failed",
      message: "agy usage timed out",
      data: { kind: "none", message: "agy usage timed out" },
    };
    const seqClient = {
      plugin: {
        list: async () => ({ data: [] }),
        check: async () => ({ data: [] }),
        update: async () => {},
      },
      rpc: () => ({
        status: async () => ({ summary: "seq status", markdown: "seq status", block: { kind: "none" } }),
        quota: async () => {
          const gate = seqGate;
          seqGate = undefined;
          if (gate) await gate;
          throw seqError;
        },
        reset: async () => ({ reset: true }),
        events: { on: () => () => {} },
      }),
    };
    const seqSession = {
      id: "ses_seq",
      key: "seq\nses_seq",
      directory: "D:\\seq\\repo",
      location: { directory: "D:\\seq\\repo" },
      server: { id: "seq", connected: true, client: seqClient, data: seqData },
    };
    const seqScreen = { composer: { model: () => ({ providerID: GUI_PROVIDER_ID, modelID: "gemini-3-pro" }) } };
    const seqCleanup = pluginDef.setup({
      ...ctx,
      signal: seqAbort.signal,
      client: seqClient,
      sessions: { current: () => seqSession, list: () => [seqSession] },
      screen: { current: () => seqScreen },
      servers: {
        list: () => ["seq"],
        get: (id: string) =>
          id === "seq" ? { id: "seq", connected: true, client: seqClient, data: seqData } : undefined,
      },
      storage: {
        memory: (key: string, { initial }: { initial: any }) => {
          if (!seqMemory.has(key)) seqMemory.set(key, structuredClone(initial));
          const store = seqMemory.get(key);
          return [store, (mutate: (draft: any) => void) => mutate(store)] as const;
        },
      },
      toast: {
        show: (opts: unknown) => {
          seqToasts.push(opts);
          return { dismiss: () => {} };
        },
      },
      add: (registry: any, item: any) => {
        if (registry === CommandToken) seqCommands.push(item);
        if (registry === ComposerPillToken) seqPills.push(item);
        return () => {};
      },
    });
    await flushReactive();
    expect(seqData.listeners.has(AGY_RPC_EVENT_TYPES.stateChanged)).toBe(true);
    expect(seqCommands.map((c) => readCommand(c).title)[2]).toBe("Antigravity: Show quota");

    let releaseSeqGate: () => void = () => {};
    seqGate = new Promise<void>((resolve) => {
      releaseSeqGate = resolve;
    });
    const seqQuotaRun = readCommand(seqCommands[2]).run();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const seqCooldownUntil = Date.now() + 120_000;
    seqData.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      kind: "cooldown",
      untilMs: seqCooldownUntil,
      message: "Antigravity global cooldown active",
    });
    expect(seqMemory.get("agy-quota-state-v2").blocks.seq).toEqual({
      kind: "cooldown",
      untilMs: seqCooldownUntil,
      message: "Antigravity global cooldown active",
    });
    releaseSeqGate();
    await seqQuotaRun;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seqMemory.get("agy-quota-state-v2").blocks.seq).toEqual({
      kind: "cooldown",
      untilMs: seqCooldownUntil,
      message: "Antigravity global cooldown active",
    });
    expect(seqMemory.get("agy-quota-state-v2").alerts.seq).toBe("Antigravity global cooldown active");
    expect(seqPills[0].show({ session: seqSession, screen: seqScreen }).label).toContain("AGY paused");
    seqAbort.abort();
    if (typeof seqCleanup === "function") seqCleanup();

    // 7. Saved update prefs (not legacy opencode.jsonc options) gate the cold-start auto-check
    const localAutoAbort = new AbortController();
    const localAutoCalls: string[] = [];
    const localAutoToasts: any[] = [];
    const localAutoPrefs = { autoCheck: false, lastCheckedAt: 0 };
    const localAutoCleanup = pluginDef.setup({
      ...ctx,
      options: { updates: { autoCheck: true } },
      signal: localAutoAbort.signal,
      stores: {
        updatePrefs: {
          get value() {
            return localAutoPrefs;
          },
          ready: () => true,
          update: (mutate: (draft: any) => void) => {
            mutate(localAutoPrefs);
          },
          set: (next: any) => {
            Object.assign(localAutoPrefs, next);
          },
        },
      },
      client: {
        plugin: {
          list: async () => {
            localAutoCalls.push("list");
            return { data: [] };
          },
          check: async () => {
            localAutoCalls.push("check");
            return { data: [] };
          },
          update: async () => {
            localAutoCalls.push("update");
          },
        },
        rpc: () => ({}),
      },
      sessions: { current: () => undefined, list: () => [] },
      screen: { current: () => undefined },
      toast: {
        show: (opts: unknown) => {
          localAutoToasts.push(opts);
          return { dismiss: () => {} };
        },
      },
      add: () => () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 1650));
    expect(localAutoCalls).toEqual([]);
    expect(localAutoToasts).toEqual([]);
    localAutoAbort.abort();
    if (typeof localAutoCleanup === "function") localAutoCleanup();

    // Legacy `gui: false` options no longer disable command and pill registration; saved settings do.
    const disabledCommands: any[] = [];
    const disabledPills: any[] = [];
    pluginDef.setup({
      ...ctx,
      options: { gui: false },
      add: (registry: any, item: any) => {
        if (registry === CommandToken) disabledCommands.push(item);
        if (registry === ComposerPillToken) disabledPills.push(item);
        return () => {};
      },
    });
    expect(disabledCommands).toHaveLength(6);
    expect(disabledPills).toHaveLength(1);
  });

  test("evaluated CJS bundle registers Antigravity SettingsPage, handles live settings_changed, MCP allowlists, token hygiene, and resetSettings", async () => {
    const code = readFileSync(bundlePath, "utf8");

    const CommandToken = { kind: "registry", id: "command" };
    const ComposerPillToken = { kind: "registry", id: "composer-pill" };
    const SettingsPageToken = { kind: "registry", id: "settings-page" };

    type KeyedHook = {
      source: () => unknown;
      fn: (value: unknown) => void;
      otherwise?: () => void;
      equals?: (prev: unknown, next: unknown) => boolean;
      lastKey: unknown;
      hasKey: boolean;
    };
    const keyedHooks: KeyedHook[] = [];

    const mockGuiSdk = {
      Plugin: { define: (def: unknown) => def },
      Command: CommandToken,
      ComposerPill: ComposerPillToken,
      SettingsPage: SettingsPageToken,
      Store: {
        global: (_schema: unknown, initial: unknown) => ({ initial }),
      },
      createKeyed(
        source: () => unknown,
        fn: (value: unknown) => void,
        options?: { otherwise?: () => void; equals?: (prev: unknown, next: unknown) => boolean },
      ) {
        keyedHooks.push({
          source,
          fn,
          otherwise: options?.otherwise,
          equals: options?.equals,
          lastKey: undefined,
          hasKey: false,
        });
      },
      createLatest() {
        return { latest: undefined, loading: false, error: undefined };
      },
    };

    function flushKeyed(): void {
      for (const hook of keyedHooks) {
        const next = hook.source();
        const isActive = next !== undefined && next !== null && next !== false;
        if (!isActive) {
          if (hook.hasKey) {
            hook.hasKey = false;
            hook.lastKey = undefined;
            hook.otherwise?.();
          }
          continue;
        }
        if (hook.hasKey && (hook.lastKey === next || hook.equals?.(hook.lastKey, next))) {
          continue;
        }
        hook.hasKey = true;
        hook.lastKey = next;
        hook.fn(next);
      }
    }

    const fakeModule = { exports: {} as Record<string, any> };
    const fakeRequire = (id: string) => {
      if (id === "@opencode/plugin/gui") return mockGuiSdk;
      if (id === "@opencode/plugin/rpc") return { Rpc };
      if (id === "effect") return { Schema };
      if (id === "solid-js") {
        return {
          createComponent: (Comp: (props: any) => any, props: any) => Comp(props),
        };
      }
      throw new Error(`Unexpected require in GUI bundle: ${id}`);
    };
    new Function("require", "exports", "module", code)(fakeRequire, fakeModule.exports, fakeModule);
    const pluginDef = fakeModule.exports.default;

    // SettingsPage registers even when gui.quotaPill and gui.commands are initially false
    const listeners = new Map<string, Set<(event: any) => void>>();
    const dataStream = {
      on(type: string, handler: (event: any) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(handler);
        return () => set?.delete(handler);
      },
      emit(type: string, event: any) {
        for (const handler of listeners.get(type) ?? []) {
          handler(event);
        }
      },
    };

    let serverSnapshot: any = {
      effective: {
        tui: { quotaIndicator: "auto", sidebar: true, commands: true },
        gui: { quotaPill: false, commands: false },
        updates: { autoCheck: false },
        codeMode: { enabled: true, mcpAllow: ["docs", "stale-mcp"], mcpDeny: [] },
        skills: true,
        worktrees: true,
        quotaBridge: { enabled: true, port: 0 },
        authMethod: "",
        mcpForward: { enabled: false, allow: [], deny: [] },
      },
      overrides: {
        gui: { quotaPill: false, commands: false },
        codeMode: { mcpAllow: ["docs", "stale-mcp"] },
      },
      quotaBridgeToken: {
        configured: false,
        source: "none",
        readOnly: false,
      },
      quotaBridgePort: {
        port: 0,
        source: "default",
        readOnly: false,
      },
      availableMcpServers: [
        { name: "docs", type: "local", status: "connected", codeModeEligible: true, forwardEligible: true },
        { name: "remote-api", type: "remote", status: "connected", codeModeEligible: false, forwardEligible: true },
      ],
      updatedAt: 1000,
    };

    const rpcLog: Array<{ method: string; input: any }> = [];
    const confirmCalls: any[] = [];
    let failNextUpdate: unknown = undefined;

    const mockClient = {
      plugin: {
        list: async () => ({ data: [] }),
        check: async () => ({ data: [] }),
        update: async () => {},
      },
      rpc: () => ({
        getSettings: async (input: any) => {
          rpcLog.push({ method: "getSettings", input });
          return structuredClone(serverSnapshot);
        },
        updateSettings: async (input: any) => {
          rpcLog.push({ method: "updateSettings", input });
          if (failNextUpdate) {
            const err = failNextUpdate;
            failNextUpdate = undefined;
            throw err;
          }
          const changedKeys: string[] = [];
          let requiresRefresh = false;
          if (input.gui?.quotaPill !== undefined) {
            serverSnapshot.effective.gui.quotaPill = input.gui.quotaPill;
            changedKeys.push("gui.quotaPill");
          }
          if (input.gui?.commands !== undefined) {
            serverSnapshot.effective.gui.commands = input.gui.commands;
            changedKeys.push("gui.commands");
          }
          if (input.skills !== undefined) {
            serverSnapshot.effective.skills = input.skills;
            changedKeys.push("skills");
            requiresRefresh = true;
          }
          if (input.codeMode?.mcpAllow !== undefined) {
            serverSnapshot.effective.codeMode.mcpAllow = [...input.codeMode.mcpAllow];
            serverSnapshot.effective.codeMode.mcpDeny = [...(input.codeMode.mcpDeny ?? [])];
            changedKeys.push("codeMode.mcpAllow");
            requiresRefresh = true;
          }
          if (input.quotaBridge?.port !== undefined) {
            if (input.quotaBridge.port === null || input.quotaBridge.port === 0) {
              serverSnapshot.effective.quotaBridge.port = 0;
              serverSnapshot.quotaBridgePort = { port: 0, source: "default", readOnly: false };
              if (serverSnapshot.overrides.quotaBridge) {
                delete serverSnapshot.overrides.quotaBridge.port;
                if (Object.keys(serverSnapshot.overrides.quotaBridge).length === 0) {
                  delete serverSnapshot.overrides.quotaBridge;
                }
              }
            } else {
              serverSnapshot.effective.quotaBridge.port = input.quotaBridge.port;
              serverSnapshot.quotaBridgePort = { port: input.quotaBridge.port, source: "storage", readOnly: false };
              serverSnapshot.overrides.quotaBridge = {
                ...(serverSnapshot.overrides.quotaBridge ?? {}),
                port: input.quotaBridge.port,
              };
            }
            changedKeys.push("quotaBridge.port");
          }
          if (input.quotaBridge?.token !== undefined) {
            if (input.quotaBridge.token === null || input.quotaBridge.token === "") {
              serverSnapshot.quotaBridgeToken = { configured: false, source: "none", readOnly: false };
              delete serverSnapshot.overrides.quotaBridge;
            } else {
              serverSnapshot.quotaBridgeToken = {
                configured: true,
                source: "storage",
                readOnly: false,
                masked: "secr…9999",
              };
              serverSnapshot.overrides.quotaBridge = { hasTokenOverride: true };
            }
            changedKeys.push("quotaBridge.token");
          }
          serverSnapshot.updatedAt += 1;
          return {
            ...structuredClone(serverSnapshot),
            requiresRefresh,
            changedKeys,
          };
        },
        resetSettings: async (input: any) => {
          rpcLog.push({ method: "resetSettings", input });
          serverSnapshot.overrides = {};
          serverSnapshot.effective.gui = { quotaPill: true, commands: true };
          serverSnapshot.effective.codeMode.mcpAllow = [];
          serverSnapshot.effective.quotaBridge = { enabled: true, port: 0 };
          serverSnapshot.quotaBridgePort = { port: 0, source: "default", readOnly: false };
          serverSnapshot.quotaBridgeToken = { configured: false, source: "none", readOnly: false };
          delete serverSnapshot.legacyOptionsNotice;
          serverSnapshot.updatedAt += 1;
          return {
            ...structuredClone(serverSnapshot),
            requiresRefresh: true,
            changedKeys: ["gui.quotaPill", "gui.commands", "codeMode.mcpAllow", "quotaBridge.port"],
          };
        },
      }),
    };

    const commands: any[] = [];
    const pills: any[] = [];
    const settingsPages: any[] = [];
    const toasts: any[] = [];
    const memoryStores = new Map<string, any>();
    const updatePrefsState = { autoCheck: false, lastCheckedAt: 0 };
    const abortController = new AbortController();

    const session = {
      id: "ses_settings_1",
      directory: "D:\\repo",
      location: { directory: "D:\\repo" },
      server: { id: "sidecar", connected: true, client: mockClient, data: dataStream },
    };
    const screen = {
      composer: {
        model: () => ({ providerID: GUI_PROVIDER_ID, modelID: "gemini-3-pro" }),
      },
    };

    const mockComponent = (kind: string) => (props: any) =>
      Object.defineProperties({ kind }, Object.getOwnPropertyDescriptors(props));

    const ui = {
      SettingsLayout: mockComponent("SettingsLayout"),
      SettingsSection: mockComponent("SettingsSection"),
      SettingsRow: mockComponent("SettingsRow"),
      Switch: mockComponent("Switch"),
      Select: mockComponent("Select"),
      TextInput: mockComponent("TextInput"),
      Button: mockComponent("Button"),
      Loader: mockComponent("Loader"),
    };

    const cleanup = pluginDef.setup({
      id: "opencode-agy-client",
      options: {},
      signal: abortController.signal,
      client: mockClient,
      icons: { antigravity: BRAND_ICON },
      stores: {
        updatePrefs: {
          get value() {
            return updatePrefsState;
          },
          ready: () => true,
          update: (mutate: (draft: any) => void) => mutate(updatePrefsState),
          set: (next: any) => Object.assign(updatePrefsState, next),
        },
      },
      sessions: { current: () => session, list: () => [session] },
      screen: { current: () => screen },
      servers: {
        list: () => ["sidecar"],
        get: (id: string) => (id === "sidecar" ? session.server : undefined),
      },
      storage: {
        memory: (key: string, { initial }: { initial: any }) => {
          if (!memoryStores.has(key)) memoryStores.set(key, structuredClone(initial));
          const store = memoryStores.get(key);
          return [store, (mutate: (draft: any) => void) => mutate(store)] as const;
        },
      },
      ui,
      dialogs: {
        confirm: async (options: unknown) => {
          confirmCalls.push(options);
          return true;
        },
        alert: async () => {},
        open: () => ({ close: () => {} }),
      },
      toast: {
        show: (opts: unknown) => {
          toasts.push(opts);
          return { dismiss: () => {} };
        },
      },
      add: (registry: any, item: any) => {
        if (registry === CommandToken) commands.push(item);
        if (registry === ComposerPillToken) pills.push(item);
        if (registry === SettingsPageToken) settingsPages.push(item);
        return () => {};
      },
    });

    // SettingsPage is registered even though quotaPill and commands are initially false
    expect(settingsPages).toHaveLength(1);
    expect(settingsPages[0].id).toBe(AGY_SETTINGS_PAGE_ID);
    expect(settingsPages[0].title).toBe("Antigravity");
    expect(settingsPages[0].icon).toBe(BRAND_ICON);
    expect(settingsPages[0].entries).toEqual(AGY_SETTINGS_SEARCH_ENTRIES);

    // Flush keyed subscription so settings_changed listener attaches and initial getSettings runs
    flushKeyed();
    await Promise.resolve();
    await Promise.resolve();
    expect(listeners.has(AGY_RPC_EVENT_TYPES.settingsChanged)).toBe(true);
    expect(rpcLog.some((c) => c.method === "getSettings")).toBe(true);

    // Saved settings (not plugin options) disable commands and hide the pill
    expect(commands[0].enabled).toBe(false);
    expect(pills[0].show({ session, screen })).toBeUndefined();

    // Live settings_changed immediately enables commands, shows ComposerPill, and syncs updates.autoCheck
    dataStream.emit(AGY_RPC_EVENT_TYPES.settingsChanged, {
      type: AGY_RPC_EVENT_TYPES.settingsChanged,
      data: {
        ...structuredClone(serverSnapshot),
        effective: {
          ...structuredClone(serverSnapshot.effective),
          gui: { quotaPill: true, commands: true },
          updates: { autoCheck: true },
        },
        requiresRefresh: false,
        changedKeys: ["gui.quotaPill", "gui.commands", "updates.autoCheck"],
      },
    });
    expect(commands[0].enabled).toBe(true);
    expect(pills[0].show({ session, screen })?.title).toBe("Antigravity");
    expect(pills[0].show({ session, screen })?.icon).toBe(BRAND_ICON);
    expect(updatePrefsState.autoCheck).toBe(true);

    // Render SettingsPage and inspect sections & controls
    const renderLayout = () => settingsPages[0].render({});
    const initialLayout = renderLayout();
    expect(initialLayout.kind).toBe("SettingsLayout");
    expect(initialLayout.title).toBe("Antigravity");

    const findSection = (title: string) => renderLayout().children.find((s: any) => s.title === title);
    const findRow = (sectionTitle: string, rowTitle: string) => {
      const children = findSection(sectionTitle)?.children;
      const list = Array.isArray(children) ? children : children ? [children] : [];
      return list.find((r: any) => r.title === rowTitle);
    };

    // Toggle bridge setting -> requiresRefresh: true adds Notice section & toast
    const skillsRow = findRow("Bridges & Authentication", "Skills bridge");
    expect(skillsRow.children.kind).toBe("Switch");
    skillsRow.children.onChange(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(findSection("Notice")?.children?.some((r: any) => r.title === "Active ACP sessions need refresh")).toBe(
      true,
    );
    expect(toasts.some((t) => t.description?.includes("/agy-refresh"))).toBe(true);

    // Remove stale MCP server not in availableMcpServers
    const staleRow = findRow("Code Mode MCP Access", "stale-mcp");
    expect(staleRow.children.kind).toBe("Button");
    expect(staleRow.children.children).toBe("Remove");
    staleRow.children.onClick();
    await Promise.resolve();
    await Promise.resolve();
    const mcpUpdate = rpcLog.findLast((c) => c.method === "updateSettings");
    expect(mcpUpdate?.input).toEqual({
      codeMode: { mcpAllow: ["docs"], mcpDeny: [] },
    });

    // Writable quota bridge token: save clears raw secret from memory state immediately
    const tokenRow = findRow("Quota Bridge", "Quota bridge access token");
    const [tokenInput, saveBtn] = tokenRow.children;
    expect(tokenInput.kind).toBe("TextInput");
    expect(tokenInput.type).toBe("password");
    expect(saveBtn.disabled).toBe(true);

    tokenInput.onInput("short");
    expect(
      findRow("Quota Bridge", `Quota Bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`),
    ).toBeDefined();
    tokenInput.onInput(`  ${"a".repeat(QUOTA_BRIDGE_TOKEN_MIN_LENGTH)}  `);
    expect(
      findRow("Quota Bridge", "Quota Bridge token must not contain leading or trailing whitespace."),
    ).toBeDefined();

    const rawSecret = "secret-token-value-with-more-than-32-chars";
    tokenInput.onInput(rawSecret);
    expect(
      findRow("Quota Bridge", `Quota Bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`),
    ).toBeUndefined();
    expect(saveBtn.disabled).toBe(false);
    saveBtn.onClick();
    await Promise.resolve();
    await Promise.resolve();

    const storeState = memoryStores.get("agy-quota-state-v2");
    expect(storeState.tokenDraft).toBe("");
    const tokenRowAfterSave = findRow("Quota Bridge", "Quota bridge access token");
    expect(tokenRowAfterSave.description).toContain("secr…9999");
    expect(tokenRowAfterSave.description).not.toContain(rawSecret);
    expect(tokenRowAfterSave.children).toHaveLength(3); // TextInput, Save, Clear

    // Clear token override
    tokenRowAfterSave.children[2].onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(rpcLog.at(-1)?.input).toEqual({ quotaBridge: { token: null } });

    // Quota bridge port renders, validates, saves, and clears cleanly
    const portRow = findRow("Quota Bridge", "Quota bridge port");
    expect(portRow.description).toContain("Automatic localhost port");
    const [portInput, portSave] = portRow.children;
    expect(portInput.kind).toBe("TextInput");
    expect(portInput.invalid).toBe(false);
    expect(portSave.disabled).toBe(false);
    portInput.onInput("65536");
    expect(portInput.invalid).toBe(true);
    expect(portSave.disabled).toBe(true);
    expect(
      findRow("Quota Bridge", "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).")?.kind,
    ).toBe("SettingsRow");
    portInput.onInput("47921");
    expect(portInput.invalid).toBe(false);
    expect(portSave.disabled).toBe(false);
    expect(
      findRow("Quota Bridge", "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto)."),
    ).toBeUndefined();
    portSave.onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(rpcLog.at(-1)?.input).toEqual({ quotaBridge: { port: 47921 } });
    expect(memoryStores.get("agy-quota-state-v2").portDraft).toBe("");
    const pinnedPortRow = findRow("Quota Bridge", "Quota bridge port");
    expect(pinnedPortRow.description).toContain("Fixed localhost port 47921");
    expect(pinnedPortRow.children[0].placeholder).toBe("47921 (saved)");

    const pinnedPortInput = pinnedPortRow.children[0];
    pinnedPortInput.onInput("0");
    pinnedPortRow.children[1].onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(rpcLog.at(-1)?.input).toEqual({ quotaBridge: { port: null } });
    expect(findRow("Quota Bridge", "Quota bridge port").description).toContain(
      "Automatic localhost port",
    );

    // Legacy opencode.json(c) options notice renders in the SettingsPage Notice section
    serverSnapshot.legacyOptionsNotice =
      "Plugin options in opencode.json(c) are no longer read. Manage settings in Antigravity Settings.";
    dataStream.emit(AGY_RPC_EVENT_TYPES.settingsChanged, {
      type: AGY_RPC_EVENT_TYPES.settingsChanged,
      data: { ...structuredClone(serverSnapshot), requiresRefresh: false, changedKeys: [] },
    });
    expect(
      findSection("Notice")?.children?.some(
        (r: any) =>
          r.title === "Old opencode.json(c) options" &&
          r.description === "Plugin options in opencode.json(c) are no longer read. Manage settings in Antigravity Settings.",
      ),
    ).toBe(true);

    // Read-only env-locked token renders disabled TextInput with no Save/Clear buttons
    dataStream.emit(AGY_RPC_EVENT_TYPES.settingsChanged, {
      type: AGY_RPC_EVENT_TYPES.settingsChanged,
      data: {
        ...structuredClone(serverSnapshot),
        quotaBridgeToken: {
          configured: true,
          source: "env",
          readOnly: true,
          masked: "env1…8888",
        },
        requiresRefresh: false,
        changedKeys: [],
      },
    });
    const envTokenRow = findRow("Quota Bridge", "Quota bridge access token");
    expect(envTokenRow.description).toContain("OPENCODE_AGY_QUOTA_BRIDGE_TOKEN");
    expect(envTokenRow.children.kind).toBe("TextInput");
    expect(envTokenRow.children.disabled).toBe(true);

    // Structured settings_error surfaces in UI Notice section and error toast
    failNextUpdate = {
      type: "settings_error",
      message: "Token is locked by environment",
      data: { code: "token_env_locked", message: "Token is locked by environment" },
    };
    const pillRow = findRow("Desktop & TUI", "Desktop quota pill");
    pillRow.children.onChange(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(
      findSection("Notice")?.children?.some(
        (r: any) =>
          r.title === "Settings error" &&
          r.description === "Token is locked by environment (OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)",
      ),
    ).toBe(true);
    expect(toasts.at(-1)).toMatchObject({
      title: "Antigravity Settings",
      description: "Token is locked by environment (OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)",
      variant: "error",
    });

    // Reset all overrides calls resetSettings({}) after a danger-marked confirmation
    const resetRow = findRow("Reset", "Reset Antigravity settings");
    resetRow.children.onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(confirmCalls.at(-1)).toEqual({
      title: "Reset Antigravity settings?",
      description: "This clears all saved settings and reverts to built-in defaults.",
      confirm: "Reset all settings",
      cancel: "Cancel",
      danger: true,
    });
    expect(rpcLog.some((c) => c.method === "resetSettings")).toBe(true);
    expect(findRow("Quota Bridge", "Quota bridge port").description).toContain("Automatic localhost port");
    expect(
      findSection("Notice")?.children?.some((r: any) => r.title === "Old opencode.json(c) options"),
    ).not.toBe(true);

    abortController.abort();
    if (typeof cleanup === "function") cleanup();
  });

  type GuiTestDataStream = {
    readonly listeners: Map<string, Set<(event: any) => void>>;
    on(type: string, handler: (event: any) => void): () => void;
    emit(type: string, event: any): void;
    count(type: string): number;
  };

  function makeGuiTestDataStream(): GuiTestDataStream {
    const listeners = new Map<string, Set<(event: any) => void>>();
    return {
      listeners,
      on(type, handler) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
      emit(type, event) {
        for (const handler of [...(listeners.get(type) ?? [])]) handler(event);
      },
      count(type) {
        return listeners.get(type)?.size ?? 0;
      },
    };
  }

  type GuiTestBundle = {
    readonly pluginDef: any;
    readonly CommandToken: any;
    readonly ComposerPillToken: any;
    readonly SettingsPageToken: any;
    flushKeyed(): void;
  };

  function loadGuiTestBundle(): GuiTestBundle {
    const code = readFileSync(bundlePath, "utf8");
    const CommandToken = { kind: "registry", id: "command" };
    const ComposerPillToken = { kind: "registry", id: "composer-pill" };
    const SettingsPageToken = { kind: "registry", id: "settings-page" };
    type KeyedHook = {
      source: () => unknown;
      fn: (value: unknown) => void;
      otherwise?: () => void;
      equals?: (prev: unknown, next: unknown) => boolean;
      lastKey: unknown;
      hasKey: boolean;
    };
    const keyedHooks: KeyedHook[] = [];
    const mockGuiSdk = {
      Plugin: { define: (def: unknown) => def },
      Command: CommandToken,
      ComposerPill: ComposerPillToken,
      SettingsPage: SettingsPageToken,
      Store: {
        global: (_schema: unknown, initial: unknown) => ({ initial }),
      },
      createKeyed(
        source: () => unknown,
        fn: (value: unknown) => void,
        options?: { otherwise?: () => void; equals?: (prev: unknown, next: unknown) => boolean },
      ) {
        keyedHooks.push({
          source,
          fn,
          otherwise: options?.otherwise,
          equals: options?.equals,
          lastKey: undefined,
          hasKey: false,
        });
      },
      createLatest() {
        return { latest: undefined, loading: false, error: undefined };
      },
    };
    const fakeModule = { exports: {} as Record<string, any> };
    const fakeRequire = (id: string) => {
      if (id === "@opencode/plugin/gui") return mockGuiSdk;
      if (id === "@opencode/plugin/rpc") return { Rpc };
      if (id === "effect") return { Schema };
      if (id === "solid-js") {
        return {
          createComponent: (Comp: (props: any) => any, props: any) => Comp(props),
        };
      }
      throw new Error(`Unexpected require in GUI bundle: ${id}`);
    };
    new Function("require", "exports", "module", code)(fakeRequire, fakeModule.exports, fakeModule);
    return {
      pluginDef: fakeModule.exports.default,
      CommandToken,
      ComposerPillToken,
      SettingsPageToken,
      flushKeyed() {
        for (const hook of keyedHooks) {
          const next = hook.source();
          const isActive = next !== undefined && next !== null && next !== false;
          if (!isActive) {
            if (hook.hasKey) {
              hook.hasKey = false;
              hook.lastKey = undefined;
              hook.otherwise?.();
            }
            continue;
          }
          if (hook.hasKey && (hook.lastKey === next || hook.equals?.(hook.lastKey, next))) continue;
          hook.hasKey = true;
          hook.lastKey = next;
          hook.fn(next);
        }
      },
    };
  }

  function makeGuiTestSettingsSnapshot(quotaPill: boolean) {
    return {
      effective: {
        tui: { quotaIndicator: "auto", sidebar: true, commands: true },
        gui: { quotaPill, commands: true },
        updates: { autoCheck: false },
        codeMode: { enabled: true, mcpAllow: [], mcpDeny: [] },
        skills: true,
        worktrees: true,
        quotaBridge: { enabled: true, port: 0 },
        authMethod: "",
        mcpForward: { enabled: false, allow: [], deny: [] },
      },
      overrides: {},
      quotaBridgeToken: { configured: false, source: "none", readOnly: false },
      quotaBridgePort: { port: 0, source: "default", readOnly: false },
      availableMcpServers: [],
      updatedAt: 1000,
    };
  }

  function createGuiTestHarness(input: {
    readonly bundle: GuiTestBundle;
    readonly client: any;
    readonly data: GuiTestDataStream;
    readonly session: any;
    readonly model?: { providerID: string; modelID: string };
    readonly ui?: Record<string, any>;
  }) {
    const toasts: any[] = [];
    const commands: any[] = [];
    const pills: any[] = [];
    const settingsPages: any[] = [];
    const alerts: any[] = [];
    const openedDialogs: any[] = [];
    const copiedTexts: string[] = [];
    const memoryStores = new Map<string, any>();
    const updatePrefsState = { autoCheck: false, lastCheckedAt: 0 };
    const abort = new AbortController();
    let session = input.session;
    let model = input.model;
    const screen = { composer: { model: () => model } };
    const { CommandToken, ComposerPillToken, SettingsPageToken } = input.bundle;
    const ctx: any = {
      id: "opencode-agy-client",
      options: {},
      signal: abort.signal,
      client: input.client,
      icons: { antigravity: BRAND_ICON },
      ui: input.ui,
      stores: {
        updatePrefs: {
          get value() {
            return updatePrefsState;
          },
          ready: () => true,
          update: (mutate: (draft: any) => void) => mutate(updatePrefsState),
          set: (next: any) => Object.assign(updatePrefsState, next),
        },
      },
      sessions: { current: () => session, list: () => (session ? [session] : []) },
      screen: { current: () => (session ? screen : undefined) },
      servers: {
        list: () => (session ? [session.server.id] : []),
        get: (id: string) => (session && id === session.server.id ? session.server : undefined),
      },
      storage: {
        memory: (key: string, { initial }: { initial: any }) => {
          if (!memoryStores.has(key)) memoryStores.set(key, structuredClone(initial));
          const store = memoryStores.get(key);
          return [store, (mutate: (draft: any) => void) => mutate(store)] as const;
        },
      },
      system: {
        copy: async (text: string) => {
          copiedTexts.push(text);
        },
      },
      toast: {
        show: (options: unknown) => {
          toasts.push(options);
          return { dismiss: () => {} };
        },
      },
      dialogs: {
        open: (render: (handle: { close: () => void }) => any) => {
          const entry = { tree: render({ close: () => {} }), closed: false };
          openedDialogs.push(entry);
          return {
            close: () => {
              entry.closed = true;
            },
          };
        },
        alert: async (options: unknown) => {
          alerts.push(options);
        },
        confirm: async () => true,
      },
      add: (registry: any, item: any) => {
        if (registry === CommandToken) commands.push(item);
        if (registry === ComposerPillToken) pills.push(item);
        if (registry === SettingsPageToken) settingsPages.push(item);
        return () => {};
      },
    };
    const cleanup = input.bundle.pluginDef.setup(ctx);
    return {
      ctx,
      screen,
      toasts,
      commands,
      pills,
      settingsPages,
      alerts,
      openedDialogs,
      copiedTexts,
      memoryStores,
      abort,
      cleanup,
      setSession: (next: any) => {
        session = next;
      },
      setModel: (next: { providerID: string; modelID: string } | undefined) => {
        model = next;
      },
    };
  }

  test("state_changed pause/resume toasts stay independent of gui.quotaPill and never duplicate", async () => {
    const bundle = loadGuiTestBundle();
    const data = makeGuiTestDataStream();
    let snapshot = makeGuiTestSettingsSnapshot(false);
    const client = {
      plugin: {
        list: async () => ({ data: [] }),
        check: async () => ({ data: [] }),
        update: async () => {},
      },
      rpc: () => ({
        getSettings: async () => structuredClone(snapshot),
        status: async () => ({ summary: "ok", markdown: "## ok", block: { kind: "none" } }),
        quota: async () => ({ text: "quota", entries: [] }),
        reset: async () => ({ reset: true }),
      }),
    };
    const session = {
      id: "ses_block_1",
      key: "block-srv\nses_block_1",
      directory: "D:\\block\\repo",
      location: { directory: "D:\\block\\repo" },
      server: { id: "block-srv", connected: true, client, data },
    };
    const harness = createGuiTestHarness({
      bundle,
      client,
      data,
      session,
      model: { providerID: GUI_PROVIDER_ID, modelID: "gemini-3-pro" },
    });

    bundle.flushKeyed();
    await Promise.resolve();
    await Promise.resolve();
    // Saved settings disable the pill: only the settings subscription stays attached.
    expect(harness.pills[0].show({ session, screen: harness.screen })).toBeUndefined();
    bundle.flushKeyed();
    expect(data.count(AGY_RPC_EVENT_TYPES.stateChanged)).toBe(1);
    expect(data.count(AGY_RPC_EVENT_TYPES.quotaUpdated)).toBe(0);

    const quotaState = () => harness.memoryStores.get("agy-quota-state-v2");
    const cooldownUntil = Date.now() + 120_000;
    const pauseToasts = () => harness.toasts.filter((t) => t.title === "Antigravity paused");
    const resumeToasts = () => harness.toasts.filter((t) => t.title === "Antigravity resumed");
    expect(quotaState().refreshTick).toBe(0);

    // A block transition still toasts with the pill off, and applies the block to shared state.
    data.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "cooldown", untilMs: cooldownUntil, message: "cooldown active" },
    });
    expect(pauseToasts()).toHaveLength(1);
    expect(harness.toasts.at(-1)).toEqual({
      title: "Antigravity paused",
      description: "Antigravity quota is paused for a cooldown.",
      variant: "default",
    });
    expect(quotaState().blocks["block-srv"]).toEqual({
      kind: "cooldown",
      untilMs: cooldownUntil,
      message: "cooldown active",
    });

    // Repeating the same block state stays silent.
    data.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "cooldown", untilMs: cooldownUntil, message: "cooldown active" },
    });
    expect(pauseToasts()).toHaveLength(1);

    // Unblocking toasts even with the pill off, and skips the pill refresh tick it cannot use.
    data.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "none" },
    });
    expect(resumeToasts()).toHaveLength(1);
    expect(harness.toasts.at(-1)).toMatchObject({ title: "Antigravity resumed", variant: "success" });
    expect(quotaState().refreshTick).toBe(0);

    // Turning the pill ON must not add a second state_changed subscription or duplicate toasts.
    snapshot = makeGuiTestSettingsSnapshot(true);
    data.emit(AGY_RPC_EVENT_TYPES.settingsChanged, {
      type: AGY_RPC_EVENT_TYPES.settingsChanged,
      data: { ...structuredClone(snapshot), requiresRefresh: false, changedKeys: ["gui.quotaPill"] },
    });
    bundle.flushKeyed();
    expect(data.count(AGY_RPC_EVENT_TYPES.stateChanged)).toBe(1);
    expect(data.count(AGY_RPC_EVENT_TYPES.quotaUpdated)).toBe(1);

    data.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "cooldown", untilMs: Date.now() + 60_000, message: "cooldown active" },
    });
    expect(pauseToasts()).toHaveLength(2);

    // Cooldown to ToS stays blocked: no toast, and no refresh tick while still blocked.
    const ticksBeforeUnblock = quotaState().refreshTick;
    data.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "tos_disabled", message: "disabled for ToS" },
    });
    expect(pauseToasts()).toHaveLength(2);
    expect(quotaState().refreshTick).toBe(ticksBeforeUnblock);

    // Unblocking with the pill ON refreshes the pill exactly once.
    data.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "none" },
    });
    expect(resumeToasts()).toHaveLength(2);
    expect(quotaState().refreshTick).toBe(ticksBeforeUnblock + 1);

    // A ToS disable escalates to an error toast.
    data.emit(AGY_RPC_EVENT_TYPES.stateChanged, {
      type: AGY_RPC_EVENT_TYPES.stateChanged,
      data: { kind: "tos_disabled", message: "disabled for ToS" },
    });
    expect(pauseToasts()).toHaveLength(3);
    expect(harness.toasts.at(-1)).toMatchObject({ title: "Antigravity paused", variant: "error" });

    harness.abort.abort();
    if (typeof harness.cleanup === "function") harness.cleanup();
  });

  test("cleanup before an in-flight quota RPC resolves ignores the late reply", async () => {
    const bundle = loadGuiTestBundle();
    const data = makeGuiTestDataStream();
    const snapshot = makeGuiTestSettingsSnapshot(true);
    let resolveQuota: ((value: any) => void) | undefined;
    const deferredQuota = new Promise((resolve) => {
      resolveQuota = resolve;
    });
    let quotaCalls = 0;
    const client = {
      plugin: {
        list: async () => ({ data: [] }),
        check: async () => ({ data: [] }),
        update: async () => {},
      },
      rpc: () => ({
        getSettings: async () => structuredClone(snapshot),
        status: async () => ({ summary: "ok", markdown: "## ok", block: { kind: "none" } }),
        quota: () => {
          quotaCalls += 1;
          return deferredQuota;
        },
        reset: async () => ({ reset: true }),
      }),
    };
    const session = {
      id: "ses_quota_dispose",
      key: "quota-dispose-srv\\nses_quota_dispose",
      directory: "D:\\quota\\repo",
      location: { directory: "D:\\quota\\repo" },
      server: { id: "quota-dispose-srv", connected: true, client, data },
    };
    const harness = createGuiTestHarness({
      bundle,
      client,
      data,
      session,
      model: { providerID: GUI_PROVIDER_ID, modelID: "gemini-3-pro" },
    });

    bundle.flushKeyed();
    await Promise.resolve();
    await Promise.resolve();

    const quotaState = () => harness.memoryStores.get("agy-quota-state-v2");
    const seededEntries = [
      {
        name: "gemini-3-pro",
        label: "Gemini 3 Pro",
        percentRemaining: 84,
        resetTimeIso: "2026-12-12T06:30:00.000Z",
      },
    ];
    data.emit(AGY_RPC_EVENT_TYPES.quotaUpdated, {
      type: AGY_RPC_EVENT_TYPES.quotaUpdated,
      data: { entries: seededEntries, updatedAt: 111 },
    });
    expect(quotaState().pushedQuotas["quota-dispose-srv"]).toMatchObject({ updatedAt: 111, entries: seededEntries });
    expect(quotaState().manualQuotas).toEqual({});

    const quotaCommand = harness.commands.find((command) => command.id === "quota");
    const pendingRun = quotaCommand.run();
    expect(quotaCalls).toBe(1);

    // Cleanup runs while ctx.signal is still unaborted and the quota RPC is still in flight.
    expect(harness.abort.signal.aborted).toBe(false);
    harness.cleanup();
    expect(harness.abort.signal.aborted).toBe(false);

    resolveQuota!({
      text: "Gemini 12%",
      entries: [
        {
          name: "gemini-3-pro",
          label: "Gemini 3 Pro",
          percentRemaining: 12,
          resetTimeIso: "2026-12-12T06:30:00.000Z",
        },
      ],
    });
    await pendingRun;
    await Promise.resolve();

    expect(quotaState().manualQuotas).toEqual({});
    expect(quotaState().pushedQuotas["quota-dispose-srv"]).toMatchObject({ updatedAt: 111, entries: seededEntries });
    expect(harness.openedDialogs).toHaveLength(0);
    expect(harness.toasts).toEqual([]);
  });

});

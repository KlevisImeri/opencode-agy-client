import { describe, expect, test } from "bun:test";
import type { IconName } from "@opencode/plugin/gui";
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

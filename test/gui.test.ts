import { describe, expect, test } from "bun:test";
import { AGY_RPC_EVENT_TYPES } from "../src/rpc.js";
import {
  GUI_PROVIDER_ID,
  applyMcpServerMode,
  buildComposerPillCapsule,
  buildComposerPillView,
  buildMcpServerRows,
  buildModelQuotaBadges,
  formatGuiPillLabel,
  formatGuiQuotaRowDetail,
  formatQuotaBridgePortDescription,
  formatQuotaBridgeTokenDescription,
  type IconName,
} from "../src/gui-helpers.js";
import {
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  countSettingsOverrides,
  formatSettingsError,
  parseQuotaResponse,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  parseStatusResponse,
  quotaIndicatorToSelectValue,
  selectValueToQuotaIndicator,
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

  test("quota indicator conversion and override counting cover all settings", () => {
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
        description: "remote · connected · not available in Code Mode",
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
        description: "In allow list (not in OpenCode MCP config)",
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
    ).toContain("temporary session token");

    expect(formatQuotaBridgePortDescription({ port: 0, source: "default", readOnly: false })).toContain(
      "Automatic localhost port",
    );
    expect(formatQuotaBridgePortDescription({ port: 47921, source: "storage", readOnly: false })).toContain(
      "Fixed localhost port 47921",
    );
    expect(formatQuotaBridgePortDescription({ port: 47922, source: "env", readOnly: true })).toContain(
      "Set by OPENCODE_AGY_QUOTA_BRIDGE_PORT (47922)",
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

  test("parseSettingsSnapshot, parseSettingsChangedEvent, and subscribeAgyRpcEvents (settings_changed)", () => {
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
  });

  test("buildModelQuotaBadges maps agy-client models through the quota-badge heuristic", () => {
    const models = [
      { providerId: "agy-client", modelId: "gemini-3-pro" },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5" },
      { providerId: "opencode", modelId: "gpt-5" },
      { providerId: "agy-client", modelId: "" },
    ];

    expect(buildModelQuotaBadges(models, SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "85% · 2h15m", critical: false },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "28% · 30m", critical: false },
    ]);

    expect(
      buildModelQuotaBadges(
        [{ providerId: "agy-client", modelId: "gemini-3-pro" }],
        [{ name: "gemini", label: "Gemini", percentRemaining: 10 }],
        undefined,
        NOW_MS,
      ),
    ).toEqual([{ providerId: "agy-client", modelId: "gemini-3-pro", label: "10%", critical: true }]);

    expect(
      buildModelQuotaBadges(models, SAMPLE_ENTRIES, { kind: "tos_disabled", message: "Disabled." }, NOW_MS),
    ).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "disabled", critical: true },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "disabled", critical: true },
    ]);

    expect(
      buildModelQuotaBadges(models, SAMPLE_ENTRIES, { kind: "cooldown", untilMs: NOW_MS + 5 * 60_000 }, NOW_MS),
    ).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "paused · 5m", critical: true },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "paused · 5m", critical: true },
    ]);

    // Expired cooldown falls back to quota labels.
    expect(buildModelQuotaBadges(models.slice(0, 1), SAMPLE_ENTRIES, { kind: "cooldown", untilMs: NOW_MS - 1_000 }, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "85% · 2h15m", critical: false },
    ]);

    // Block info alone still produces badges with no quota entries.
    expect(buildModelQuotaBadges(models.slice(0, 1), [], { kind: "tos_disabled" }, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "disabled", critical: true },
    ]);

    expect(buildModelQuotaBadges(models, [], undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges([], SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges(undefined, SAMPLE_ENTRIES, undefined, NOW_MS)).toEqual([]);
    expect(buildModelQuotaBadges(null, null, undefined, NOW_MS)).toEqual([]);
    for (const badge of buildModelQuotaBadges(models, SAMPLE_ENTRIES, undefined, NOW_MS)) {
      expect("left" in badge).toBe(false);
    }
  });

  test("buildModelQuotaBadges matches the per-class lowest quota entry with claude/gpt precedence and fallbacks", () => {
    const classEntries: QuotaEntryLike[] = [
      { name: "gemini-main", label: "Gemini Main", percentRemaining: 80 },
      { name: "gemini-alt", label: "Gemini Alt", percentRemaining: 60 },
      { name: "claude-main", label: "Claude Main", percentRemaining: 28 },
      { name: "gpt-main", label: "GPT Main", percentRemaining: 10 },
      { name: "other-main", label: "Other Main", percentRemaining: 50 },
    ];
    const classModels = [
      { providerId: "agy-client", modelId: "gemini-3-pro" },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5" },
      { providerId: "agy-client", modelId: "gpt-5-agy" },
      { providerId: "agy-client", modelId: "agy-orchestrator" },
      { providerId: "agy-client", modelId: "unknown-model" },
      { providerId: "agy-client", modelId: "gemini-gpt-hybrid" },
    ];

    expect(buildModelQuotaBadges(classModels, classEntries, undefined, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "60%", critical: false },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "10%", critical: true },
      { providerId: "agy-client", modelId: "gpt-5-agy", label: "10%", critical: true },
      { providerId: "agy-client", modelId: "agy-orchestrator", label: "60%", critical: false },
      { providerId: "agy-client", modelId: "unknown-model", label: "10%", critical: true },
      { providerId: "agy-client", modelId: "gemini-gpt-hybrid", label: "10%", critical: true },
    ]);

    // A class filter with no matching entries falls back to the overall lowest entry.
    expect(
      buildModelQuotaBadges(
        [{ providerId: "agy-client", modelId: "claude-sonnet-4-5" }],
        [
          { name: "gemini-main", label: "Gemini Main", percentRemaining: 80 },
          { name: "gemini-alt", label: "Gemini Alt", percentRemaining: 60 },
        ],
        undefined,
        NOW_MS,
      ),
    ).toEqual([{ providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "60%", critical: false }]);

    // Ties keep the first lowest entry, and non-finite percents are ignored.
    expect(
      buildModelQuotaBadges(
        [{ providerId: "agy-client", modelId: "gemini-3-pro" }],
        [
          { name: "gemini-bad", label: "Gemini Bad", percentRemaining: Number.NaN },
          { name: "gemini-first", label: "Gemini First", percentRemaining: 60, resetTimeIso: new Date(NOW_MS + 30 * 60_000).toISOString() },
          { name: "gemini-second", label: "Gemini Second", percentRemaining: 60, resetTimeIso: new Date(NOW_MS + 2 * 60 * 60_000).toISOString() },
        ],
        undefined,
        NOW_MS,
      ),
    ).toEqual([{ providerId: "agy-client", modelId: "gemini-3-pro", label: "60% · 30m", critical: false }]);

    // An active block from alert text overrides every model class.
    expect(buildModelQuotaBadges(classModels.slice(0, 2), classEntries, { alert: "Antigravity cooldown active." }, NOW_MS)).toEqual([
      { providerId: "agy-client", modelId: "gemini-3-pro", label: "paused", critical: true },
      { providerId: "agy-client", modelId: "claude-sonnet-4-5", label: "paused", critical: true },
    ]);
  });

  test("buildComposerPillCapsule computes capsule metadata without rows or actions", () => {
    expect(
      buildComposerPillCapsule({
        providerID: "anthropic",
        modelID: "claude-sonnet-4-5",
        entries: SAMPLE_ENTRIES,
        loading: false,
        hasError: false,
        nowMs: NOW_MS,
      }),
    ).toBeUndefined();

    const capsule = buildComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: SAMPLE_ENTRIES,
      loading: false,
      hasError: false,
      idleIcon: BRAND_ICON,
      nowMs: NOW_MS,
    });
    expect(capsule).toEqual({
      label: "AGY 85% · 2h15m",
      icon: BRAND_ICON,
      title: "Antigravity",
    });
    expect("rows" in capsule!).toBe(false);

    const lowCapsule = buildComposerPillCapsule({
      providerID: GUI_PROVIDER_ID,
      modelID: "gemini-3-pro",
      entries: [{ name: "gemini", label: "Gemini", percentRemaining: 10 }],
      loading: false,
      hasError: false,
      nowMs: NOW_MS,
    });
    expect(lowCapsule).toEqual({ label: "AGY 10%", icon: "status", title: "Antigravity" });
  });
});

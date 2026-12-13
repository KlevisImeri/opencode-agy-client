import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import plugin from "../src/index.js";
import { clearAgyQuotaCache, fetchAgyQuotaStructured } from "../src/binary.js";
import { isValidQuotaBridgeToken, QUOTA_BRIDGE_TOKEN_ENV, startAgyQuotaBridge } from "../src/quota-bridge.js";
import { AGY_RPC_EVENT_TYPES, AgyRpc } from "../src/rpc.js";
import { AgySessionBridge } from "../src/session-bridge.js";
import {
  applyPatchToOverrides,
  parseBasePluginSettings,
  resolveQuotaBridgeTokenState,
  sanitizeStoredOverrides,
  toPublicOverrides,
} from "../src/settings-store.js";

interface RpcErrorEnvelope {
  readonly __rpcError: true;
  readonly name: string;
  readonly message: string;
  readonly data: any;
}

function isRpcError(value: unknown): value is RpcErrorEnvelope {
  return Boolean(value && typeof value === "object" && (value as any).__rpcError === true);
}

function createTempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-settings-test-"));
}

async function setupMockPlugin(params?: {
  readonly options?: Record<string, any>;
  readonly initialStorage?: Record<string, any>;
  readonly mcpConfigEntries?: ReadonlyArray<readonly [string, any]>;
  readonly mcpLiveList?: ReadonlyArray<any>;
  readonly directory?: string;
}) {
  const dir = params?.directory ?? createTempWorkspace();
  const storageMap = new Map<string, any>(Object.entries(params?.initialStorage ?? {}));
  let registeredHandlers: Record<string, (input: any, ctx: any) => Promise<any>> = {};
  const emittedEvents: Array<{ readonly type: string; readonly payload: any }> = [];

  const mockCtx: any = {
    location: { directory: dir, project: { id: "proj-test" } },
    options: params?.options ?? {},
    storage: {
      get: async (key: string) => {
        const val = storageMap.get(key);
        return val === undefined ? undefined : structuredClone(val);
      },
      set: async (key: string, value: any) => {
        storageMap.set(key, structuredClone(value));
      },
      remove: async (key: string) => {
        storageMap.delete(key);
      },
    },
    mcp: {
      transform: async (fn: (editor: any) => void) => {
        fn({
          list: () => params?.mcpConfigEntries ?? [],
        });
        return { dispose: async () => {} };
      },
      list: async () => ({ data: params?.mcpLiveList ?? [] }),
    },
    provider: {
      transform: async (fn: (editor: any) => void) => {
        fn({
          get: () => undefined,
          remove: () => {},
          add: () => {},
        });
      },
      reload: async () => {},
    },
    aisdk: {
      hook: async () => {},
    },
    session: {
      hook: async () => {},
      get: async () => undefined,
    },
    permission: {
      assert: async () => {},
    },
    command: {
      transform: async () => {},
    },
    rpc: {
      register: async (_def: any, handlers: any) => {
        registeredHandlers = handlers;
        return {
          events: {
            emit: async (type: string, payload: any) => {
              emittedEvents.push({ type, payload: structuredClone(payload) });
            },
          },
          dispose: async () => {},
        };
      },
    },
  };

  const cleanup = await plugin.setup(mockCtx);
  const rpcContext = {
    error: (name: string, message: string, data: any): RpcErrorEnvelope => ({
      __rpcError: true,
      name,
      message,
      data,
    }),
  };

  const callRpc = async (method: string, input: any = {}) => {
    const handler = registeredHandlers[method];
    if (!handler) throw new Error(`RPC method not registered: ${method}`);
    return handler(input, rpcContext);
  };

  return {
    dir,
    storageMap,
    emittedEvents,
    callRpc,
    cleanup: async () => {
      if (typeof cleanup === "function") await cleanup();
      if (!params?.directory) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

const originalQuotaEnvToken = process.env[QUOTA_BRIDGE_TOKEN_ENV];

afterEach(() => {
  if (originalQuotaEnvToken === undefined) {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
  } else {
    process.env[QUOTA_BRIDGE_TOKEN_ENV] = originalQuotaEnvToken;
  }
});

describe("AgyRpc settings schema", () => {
  test("exports settingsChanged event type and defines getSettings, updateSettings, resetSettings, and settings_changed", () => {
    expect(AGY_RPC_EVENT_TYPES.settingsChanged).toBe("rpc.agy-client.settings_changed");
    const def = AgyRpc as any;
    expect(def.methods.getSettings.output.required).toEqual([
      "effective",
      "overrides",
      "quotaBridgeToken",
      "availableMcpServers",
      "updatedAt",
    ]);
    expect(def.methods.updateSettings.output.required).toContain("requiresRefresh");
    expect(def.methods.updateSettings.output.required).toContain("changedKeys");
    expect(def.methods.updateSettings.errors.settings_error.properties.code.enum).toContain("token_env_locked");
    expect(def.methods.resetSettings.input.properties.sections.items.enum).toContain("mcpForward");
    expect(def.events.settings_changed.schema.required).toContain("requiresRefresh");
    expect(def.events.settings_changed.schema.required).toContain("changedKeys");
  });
});

describe("server settings persistence and RPC handlers", () => {
  test("enforces precedence: storage > opencode.jsonc > defaults and persists across reload", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const dir = createTempWorkspace();
    const sharedStorage: Record<string, any> = {};

    const first = await setupMockPlugin({
      directory: dir,
      options: {
        tui: { quotaIndicator: false, sidebar: false, commands: true },
        gui: { quotaPill: false, commands: true },
        updates: { autoCheck: false },
        codeMode: { enabled: true, mcpAllow: ["from-config"], mcpDeny: ["blocked-config"] },
        skills: false,
        worktrees: true,
        quotaBridge: { enabled: false },
        authMethod: "oauth-business",
        mcpForward: { enabled: true, allow: ["fwd-config"], deny: ["deny-config"] },
      },
      initialStorage: sharedStorage,
    });

    try {
      const initial = await first.callRpc("getSettings");
      expect(initial.effective).toEqual({
        tui: { quotaIndicator: false, sidebar: false, commands: true },
        gui: { quotaPill: false, commands: true },
        updates: { autoCheck: false },
        codeMode: { enabled: true, mcpAllow: ["from-config"], mcpDeny: ["blocked-config"] },
        skills: false,
        worktrees: true,
        quotaBridge: { enabled: false },
        authMethod: "oauth-business",
        mcpForward: { enabled: true, allow: ["fwd-config"], deny: ["deny-config"] },
      });
      expect(initial.overrides).toEqual({});

      // Override a subset via updateSettings
      const updated = await first.callRpc("updateSettings", {
        tui: { sidebar: true, quotaIndicator: "auto" },
        updates: { autoCheck: true },
        skills: true,
        authMethod: "agent-platform",
      });
      expect(isRpcError(updated)).toBe(false);
      expect(updated.requiresRefresh).toBe(true);
      expect(updated.changedKeys).toEqual(["tui.quotaIndicator", "tui.sidebar", "updates.autoCheck", "skills", "authMethod"]);
      expect(updated.effective.tui).toEqual({ quotaIndicator: "auto", sidebar: true, commands: true });
      expect(updated.effective.gui).toEqual({ quotaPill: false, commands: true });
      expect(updated.effective.updates).toEqual({ autoCheck: true });
      expect(updated.effective.skills).toBe(true);
      expect(updated.effective.authMethod).toBe("agent-platform");
      expect(updated.overrides).toEqual({
        tui: { quotaIndicator: "auto", sidebar: true },
        updates: { autoCheck: true },
        skills: true,
        authMethod: "agent-platform",
      });

      // status RPC reflects updated tui settings immediately
      const status = await first.callRpc("status");
      expect(status.tui).toEqual({
        enabled: true,
        commands: true,
        quotaIndicator: "auto",
        sidebar: true,
      });

      // Verify settings_changed event emitted
      const evt = first.emittedEvents.find((e) => e.type === "settings_changed");
      expect(evt).toBeDefined();
      expect(evt?.payload.requiresRefresh).toBe(true);
      expect(evt?.payload.effective.skills).toBe(true);

      // Copy persisted storage to a fresh plugin setup (simulating restart)
      for (const [k, v] of first.storageMap.entries()) {
        sharedStorage[k] = v;
      }
    } finally {
      await first.cleanup();
    }

    const second = await setupMockPlugin({
      directory: dir,
      options: {
        tui: { quotaIndicator: false, sidebar: false, commands: true },
        gui: { quotaPill: false, commands: true },
        updates: { autoCheck: false },
        skills: false,
        quotaBridge: { enabled: false },
        authMethod: "oauth-business",
      },
      initialStorage: sharedStorage,
    });

    try {
      const reloaded = await second.callRpc("getSettings");
      expect(reloaded.effective.tui.sidebar).toBe(true);
      expect(reloaded.effective.tui.quotaIndicator).toBe("auto");
      expect(reloaded.effective.updates.autoCheck).toBe(true);
      expect(reloaded.effective.skills).toBe(true);
      expect(reloaded.effective.authMethod).toBe("agent-platform");
      // Non-overridden opencode.jsonc option still applies
      expect(reloaded.effective.gui.quotaPill).toBe(false);
    } finally {
      await second.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("UI-only updates set requiresRefresh: false and resetSettings clears keys, sections, or all overrides", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      options: {
        tui: { sidebar: true },
        gui: { quotaPill: true },
        quotaBridge: { enabled: false },
      },
    });

    try {
      const uiUpdate = await harness.callRpc("updateSettings", {
        tui: { sidebar: false, commands: false },
        gui: { quotaPill: false },
        updates: { autoCheck: false },
      });
      expect(uiUpdate.requiresRefresh).toBe(false);
      expect(uiUpdate.changedKeys).toEqual(["tui.sidebar", "tui.commands", "gui.quotaPill", "updates.autoCheck"]);

      // Reset a single key
      const resetOne = await harness.callRpc("resetSettings", { keys: ["tui.sidebar"] });
      expect(resetOne.requiresRefresh).toBe(false);
      expect(resetOne.changedKeys).toEqual(["tui.sidebar"]);
      expect(resetOne.effective.tui.sidebar).toBe(true);
      expect(resetOne.effective.tui.commands).toBe(false);
      expect(resetOne.overrides.tui).toEqual({ commands: false });

      // Reset a section
      const resetSection = await harness.callRpc("resetSettings", { sections: ["gui"] });
      expect(resetSection.effective.gui.quotaPill).toBe(true);
      expect(resetSection.overrides.gui).toBeUndefined();

      // Reset all remaining overrides
      const resetAll = await harness.callRpc("resetSettings", {});
      expect(resetAll.overrides).toEqual({});
      expect(resetAll.effective.tui.commands).toBe(true);
      expect(resetAll.effective.updates.autoCheck).toBe(true);
      expect(harness.storageMap.has("opencode-agy-client:settings:v1")).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  test("masks quotaBridge.token, never leaks raw secret, and enforces OPENCODE_AGY_QUOTA_BRIDGE_TOKEN read-only lock", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const configToken = "c".repeat(32) + "9876";
    const storageToken = "s".repeat(32) + "4321";

    const harness = await setupMockPlugin({
      options: {
        quotaBridge: { enabled: true, port: 0, token: configToken },
      },
    });

    try {
      // Initially comes from config, masked, readOnly: false
      const snap1 = await harness.callRpc("getSettings");
      expect(snap1.quotaBridgeToken).toEqual({
        configured: true,
        source: "config",
        readOnly: false,
        masked: "••••••••9876",
      });
      expect(JSON.stringify(snap1)).not.toContain(configToken);

      // Rejects too-short token
      const shortErr = await harness.callRpc("updateSettings", { quotaBridge: { token: "too-short" } });
      expect(isRpcError(shortErr)).toBe(true);
      if (isRpcError(shortErr)) {
        expect(shortErr.name).toBe("settings_error");
        expect(shortErr.data.code).toBe("invalid_token");
      }

      // Accepts valid >=32-char token, stores it, restarts bridge, never leaks raw token
      const updated = await harness.callRpc("updateSettings", { quotaBridge: { token: storageToken } });
      expect(isRpcError(updated)).toBe(false);
      expect(updated.requiresRefresh).toBe(false);
      expect(updated.changedKeys).toEqual(["quotaBridge.token"]);
      expect(updated.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••4321",
      });
      expect(updated.overrides.quotaBridge?.hasTokenOverride).toBe(true);
      expect(JSON.stringify(updated)).not.toContain(storageToken);
      expect(JSON.stringify(harness.emittedEvents)).not.toContain(storageToken);

      // Clearing token reverts to config token
      const cleared = await harness.callRpc("updateSettings", { quotaBridge: { token: null } });
      expect(cleared.quotaBridgeToken).toEqual({
        configured: true,
        source: "config",
        readOnly: false,
        masked: "••••••••9876",
      });
      expect(cleared.overrides.quotaBridge).toBeUndefined();
    } finally {
      await harness.cleanup();
    }

    // Now test with external OPENCODE_AGY_QUOTA_BRIDGE_TOKEN env var set
    const envToken = "e".repeat(32) + "abcd";
    process.env[QUOTA_BRIDGE_TOKEN_ENV] = envToken;
    const lockedHarness = await setupMockPlugin({
      options: {
        quotaBridge: { enabled: true, port: 0 },
      },
    });
    try {
      const snap = await lockedHarness.callRpc("getSettings");
      expect(snap.quotaBridgeToken).toEqual({
        configured: true,
        source: "env",
        readOnly: true,
        masked: "••••••••abcd",
      });
      expect(JSON.stringify(snap)).not.toContain(envToken);

      const err = await lockedHarness.callRpc("updateSettings", {
        quotaBridge: { token: storageToken },
      });
      expect(isRpcError(err)).toBe(true);
      if (isRpcError(err)) {
        expect(err.name).toBe("settings_error");
        expect(err.data.code).toBe("token_env_locked");
      }
    } finally {
      await lockedHarness.cleanup();
    }
  });

  test("ephemeral auto-generated quota bridge token is NOT misclassified as env-locked", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      options: {
        quotaBridge: { enabled: true, port: 0 },
      },
    });
    try {
      // startAgyQuotaBridge wrote an ephemeral token to process.env, but getSettings must still show source: "none", readOnly: false
      const snap = await harness.callRpc("getSettings");
      expect(snap.quotaBridgeToken).toEqual({
        configured: false,
        source: "none",
        readOnly: false,
      });

      const customToken = "x".repeat(32) + "1234";
      const updated = await harness.callRpc("updateSettings", { quotaBridge: { token: customToken } });
      expect(isRpcError(updated)).toBe(false);
      expect(updated.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••1234",
      });
    } finally {
      await harness.cleanup();
    }
  });

  test("quotaBridge.enabled toggle starts and stops the loopback HTTP server cleanly", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const token = "q".repeat(32) + "7777";
    const harness = await setupMockPlugin({
      options: {
        quotaBridge: { enabled: false, port: 0, token },
      },
    });
    try {
      const statusOff = await harness.callRpc("status", { verbose: true });
      expect(statusOff.summary).toMatch(/Quota bridge\s+disabled/);

      // Enable quota bridge via updateSettings
      const enabledRes = await harness.callRpc("updateSettings", { quotaBridge: { enabled: true } });
      expect(enabledRes.effective.quotaBridge.enabled).toBe(true);
      expect(enabledRes.requiresRefresh).toBe(false);

      const statusOn = await harness.callRpc("status", { verbose: true });
      const urlMatch = statusOn.summary.match(/http:\/\/127\.0\.0\.1:\d+\/quota/);
      expect(urlMatch).not.toBeNull();
      const url = urlMatch![0];

      // Confirm HTTP server is listening and enforces Bearer token
      const unauthRes = await fetch(url);
      expect(unauthRes.status).toBe(401);

      // Disable quota bridge again and confirm server stops cleanly
      const disabledRes = await harness.callRpc("updateSettings", { quotaBridge: { enabled: false } });
      expect(disabledRes.effective.quotaBridge.enabled).toBe(false);
      const statusOffAgain = await harness.callRpc("status", { verbose: true });
      expect(statusOffAgain.summary).toMatch(/Quota bridge\s+disabled/);
    } finally {
      await harness.cleanup();
    }
  });

  test("discovers live MCP servers and excludes internal agy-client servers", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      options: { quotaBridge: { enabled: false } },
      mcpConfigEntries: [
        ["code", { type: "local", command: ["node", "code.mjs"] }],
        ["opencode-skill", { type: "local", command: ["node", "skill.mjs"] }],
        ["opencode-worktree", { type: "local", command: ["node", "wt.mjs"] }],
        ["opencode-subagent", { type: "local", command: ["node", "sub.mjs"] }],
        ["filesystem", { type: "local", command: ["npx", "mcp-fs"] }],
        ["no-cm", { type: "local", command: ["npx", "mcp-nocm"], codemode: false }],
        ["remote-api", { type: "remote", url: "https://example.com/mcp" }],
        ["disabled-srv", { type: "local", command: ["npx", "mcp-off"], disabled: true }],
      ],
      mcpLiveList: [
        { name: "code", status: { status: "connected" } },
        { name: "filesystem", status: { status: "connected" } },
        { name: "remote-api", status: { status: "failed", error: "timeout" } },
        { name: "live-only", status: { status: "pending" } },
      ],
    });

    try {
      const snap = await harness.callRpc("getSettings");
      const names = snap.availableMcpServers.map((s: any) => s.name);
      expect(names).toEqual(["disabled-srv", "filesystem", "live-only", "no-cm", "remote-api"]);

      const byName = new Map<string, any>(snap.availableMcpServers.map((s: any) => [s.name, s]));
      expect(byName.get("filesystem")).toEqual({
        name: "filesystem",
        type: "local",
        status: "connected",
        codeModeEligible: true,
        forwardEligible: true,
      });
      expect(byName.get("no-cm")).toEqual({
        name: "no-cm",
        type: "local",
        status: "unknown",
        codemode: false,
        codeModeEligible: false,
        forwardEligible: true,
      });
      expect(byName.get("remote-api")).toEqual({
        name: "remote-api",
        type: "remote",
        status: "failed",
        codeModeEligible: false,
        forwardEligible: true,
      });
      expect(byName.get("disabled-srv")).toEqual({
        name: "disabled-srv",
        type: "local",
        status: "disabled",
        disabled: true,
        codeModeEligible: false,
        forwardEligible: false,
      });
      expect(byName.get("live-only")).toEqual({
        name: "live-only",
        type: "unknown",
        status: "pending",
        codeModeEligible: false,
        forwardEligible: false,
      });
    } finally {
      await harness.cleanup();
    }
  });

  test("validates authMethod and resetSettings inputs with structured settings_error", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      options: { quotaBridge: { enabled: false } },
    });
    try {
      const badAuth = await harness.callRpc("updateSettings", { authMethod: "invalid-method" });
      expect(isRpcError(badAuth)).toBe(true);
      if (isRpcError(badAuth)) {
        expect(badAuth.data.code).toBe("invalid_auth_method");
      }

      const badSection = await harness.callRpc("resetSettings", { sections: ["nonexistent"] });
      expect(isRpcError(badSection)).toBe(true);
      if (isRpcError(badSection)) {
        expect(badSection.data.code).toBe("invalid_input");
      }

      const badKey = await harness.callRpc("resetSettings", { keys: ["tui.doesNotExist"] });
      expect(isRpcError(badKey)).toBe(true);
      if (isRpcError(badKey)) {
        expect(badKey.data.code).toBe("invalid_input");
      }
    } finally {
      await harness.cleanup();
    }
  });

  test("a saved authMethod override of \"\" wins over opencode.jsonc authMethod at startup", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevAcpAuth = process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    const harness = await setupMockPlugin({
      options: { authMethod: "gemini-api-key", quotaBridge: { enabled: false } },
      initialStorage: { "opencode-agy-client:settings:v1": { authMethod: "" } },
    });
    try {
      const snap = await harness.callRpc("getSettings");
      expect(snap.effective.authMethod).toBe("");
      expect(snap.overrides.authMethod).toBe("");

      const status = await harness.callRpc("status", { verbose: true });
      expect(status.summary).toContain("cached-login");
      expect(status.summary).not.toContain("gemini-api-key");
    } finally {
      await harness.cleanup();
      if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
      if (prevAcpAuth !== undefined) process.env.ANTIGRAVITY_ACP_AUTH_METHOD = prevAcpAuth;
    }
  });

  test("emits settings_changed and bumps updatedAt when a patch adds an override that matches the base value", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({
      options: { quotaBridge: { enabled: false }, tui: { sidebar: true } },
    });
    try {
      const before = await harness.callRpc("getSettings");
      expect(before.effective.tui.sidebar).toBe(true);
      expect(before.overrides.tui).toBeUndefined();
      const emittedBefore = harness.emittedEvents.filter((event) => event.type === "settings_changed").length;

      await new Promise((resolve) => setTimeout(resolve, 5));
      const res = await harness.callRpc("updateSettings", { tui: { sidebar: true } });
      expect(res.changedKeys).toEqual([]);
      expect(res.requiresRefresh).toBe(false);
      expect(res.effective.tui.sidebar).toBe(true);
      expect(res.overrides.tui).toEqual({ sidebar: true });
      expect(res.updatedAt).toBeGreaterThan(before.updatedAt);

      const emitted = harness.emittedEvents.filter((event) => event.type === "settings_changed");
      expect(emitted.length).toBe(emittedBefore + 1);
      expect(emitted.at(-1)?.payload.overrides.tui).toEqual({ sidebar: true });

      const repeated = await harness.callRpc("updateSettings", { tui: { sidebar: true } });
      expect(repeated.updatedAt).toBe(res.updatedAt);
      expect(harness.emittedEvents.filter((event) => event.type === "settings_changed").length).toBe(emittedBefore + 1);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("quotaBridge.token strict validation and env-lock alignment", () => {
  test("rejects padded, whitespace-only, and short tokens in config, storage, and update patches", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const valid = "v".repeat(40);
    const padded = `  ${valid}  `;

    expect(isValidQuotaBridgeToken(valid)).toBe(true);
    expect(isValidQuotaBridgeToken("v".repeat(31))).toBe(false);
    expect(isValidQuotaBridgeToken(" ".repeat(40))).toBe(false);
    expect(isValidQuotaBridgeToken(padded)).toBe(false);
    expect(isValidQuotaBridgeToken(`${valid}  `)).toBe(false);
    expect(isValidQuotaBridgeToken(undefined)).toBe(false);

    expect(parseBasePluginSettings({ quotaBridge: { token: padded } }).configQuotaToken).toBeUndefined();
    expect(parseBasePluginSettings({ quotaBridge: { token: valid } }).configQuotaToken).toBe(valid);
    expect(sanitizeStoredOverrides({ quotaBridge: { token: padded } }).quotaBridge).toBeUndefined();
    expect(sanitizeStoredOverrides({ quotaBridge: { token: valid } }).quotaBridge).toEqual({ token: valid });

    const paddedPatch = applyPatchToOverrides({}, { quotaBridge: { token: padded } }, () => undefined);
    expect(paddedPatch.ok).toBe(false);
    if (!paddedPatch.ok) {
      expect(paddedPatch.code).toBe("invalid_token");
    }
    const whitespacePatch = applyPatchToOverrides({}, { quotaBridge: { token: " ".repeat(40) } }, () => undefined);
    expect(whitespacePatch.ok).toBe(false);
    if (!whitespacePatch.ok) {
      expect(whitespacePatch.code).toBe("invalid_token");
    }
    const validPatch = applyPatchToOverrides({}, { quotaBridge: { token: valid } }, () => undefined);
    expect(validPatch.ok).toBe(true);
    if (validPatch.ok) {
      expect(validPatch.next.quotaBridge).toEqual({ token: valid });
    }

    const state = resolveQuotaBridgeTokenState(parseBasePluginSettings({ quotaBridge: { token: padded } }), {}, undefined);
    expect(state.info).toEqual({ configured: false, source: "none", readOnly: false });
    expect(state.effectiveToken).toBeUndefined();
  });

  test("a short or padded OPENCODE_AGY_QUOTA_BRIDGE_TOKEN is ignored instead of locking quotaBridge.token", async () => {
    const storageToken = "s".repeat(40);
    for (const envValue of ["short-env-token", `${"e".repeat(40)}  `, " ".repeat(40)]) {
      process.env[QUOTA_BRIDGE_TOKEN_ENV] = envValue;
      const harness = await setupMockPlugin({ options: { quotaBridge: { enabled: false } } });
      try {
        const snap = await harness.callRpc("getSettings");
        expect(snap.quotaBridgeToken).toEqual({ configured: false, source: "none", readOnly: false });

        const updated = await harness.callRpc("updateSettings", { quotaBridge: { token: storageToken } });
        expect(isRpcError(updated)).toBe(false);
        expect(updated.quotaBridgeToken).toEqual({
          configured: true,
          source: "storage",
          readOnly: false,
          masked: "••••••••ssss",
        });
      } finally {
        await harness.cleanup();
      }
    }
  });
});

describe("AgySessionBridge.updateRuntimeConfig", () => {
  test("applies bridge, MCP, and authMethod updates to status and new sessions", async () => {
    const dir = createTempWorkspace();
    const mcpServers: Array<readonly [string, any]> = [
      ["alpha", { type: "local", command: ["node", "alpha.mjs"] }],
      ["beta", { type: "local", command: ["node", "beta.mjs"] }],
    ];
    const bridge = new AgySessionBridge(
      {
        location: { directory: dir, project: { id: "proj-1" } },
        storage: {
          get: async () => undefined,
          set: async () => {},
          remove: async () => {},
        },
        session: { get: async () => undefined },
        permission: { assert: async () => {} },
        provider: { reload: async () => {} },
        skill: { list: async () => [] } as any,
        worktree: { list: async () => [] },
      },
      dir,
      {
        authMethod: "oauth-personal",
        codeMode: { enabled: false },
        skills: false,
        worktrees: false,
        mcpForward: { enabled: true, allow: ["alpha"] },
        getOpenCodeMcpServers: () => mcpServers,
        disableHandover: true,
      },
    );

    try {
      const before = bridge.getStatusSnapshot();
      expect(before.bridges.codeMode.state).toBe("disabled");
      expect(before.bridges.skills.state).toBe("disabled");
      expect(before.bridges.worktrees.state).toBe("disabled");
      expect(before.bridges.forwardedMcp).toEqual(["alpha"]);
      expect(before.auth.method).toBe("oauth-personal");

      await bridge.updateRuntimeConfig({
        authMethod: "agent-platform",
        codeMode: { enabled: true, mcpAllow: ["alpha", "beta"], mcpDeny: ["beta"] },
        skills: true,
        worktrees: true,
        mcpForward: { enabled: true, allow: ["beta"] },
      });

      const after = bridge.getStatusSnapshot();
      expect(after.bridges.codeMode.state).toBe("enabled");
      if (after.bridges.codeMode.state === "enabled") {
        expect(after.bridges.codeMode.proxiedMcps).toEqual(["alpha"]);
      }
      expect(after.bridges.skills.state).toBe("enabled");
      expect(after.bridges.worktrees.state).toBe("enabled");
      expect(after.bridges.forwardedMcp).toEqual(["beta"]);
      expect(after.auth.method).toBe("agent-platform");

      // Disabling again updates status cleanly without throwing
      await bridge.updateRuntimeConfig({
        authMethod: undefined,
        codeMode: { enabled: false, mcpAllow: [], mcpDeny: [] },
        skills: false,
        worktrees: false,
        mcpForward: { enabled: false, allow: ["beta"] },
      });
      const disabledAgain = bridge.getStatusSnapshot();
      expect(disabledAgain.bridges.codeMode.state).toBe("disabled");
      expect(disabledAgain.bridges.skills.state).toBe("disabled");
      expect(disabledAgain.bridges.worktrees.state).toBe("disabled");
      expect(disabledAgain.bridges.forwardedMcp).toEqual([]);
    } finally {
      await bridge.disposeAll({ allowHandover: false });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- Slice A #4: resolveQuotaBridgeTokenState & quotaBridge.token validation/masking PBT ---

const shortTokenGen = gen
  .oneOf(gen.int({ min: 5, max: 27 }), gen.constant(27))
  .flatMap((suffixLen) =>
    gen.string({ charset: "alphanumeric", minLength: suffixLen, maxLength: suffixLen }).map((s) => `tok_${s}`),
  );

const validTokenGen = gen
  .oneOf(gen.int({ min: 28, max: 40 }), gen.constant(28))
  .flatMap((suffixLen) =>
    gen.string({ charset: "alphanumeric", minLength: suffixLen, maxLength: suffixLen }).map((s) => `tok_${s}`),
  );

propTest(
  "resolveQuotaBridgeTokenState and token validation reject tokens shorter than 32 chars without leaking raw text",
  property(shortTokenGen, (shortToken) => {
    expect(shortToken.trim().length).toBeLessThan(32);

    const base = parseBasePluginSettings({ quotaBridge: { token: shortToken } });
    expect(base.configQuotaToken).toBeUndefined();

    const sanitized = sanitizeStoredOverrides({ quotaBridge: { token: shortToken } });
    expect(sanitized.quotaBridge?.token).toBeUndefined();

    const patchRes = applyPatchToOverrides({}, { quotaBridge: { token: shortToken } }, () => undefined);
    expect(patchRes.ok).toBe(false);
    if (!patchRes.ok) {
      expect(patchRes.code).toBe("invalid_token");
      expect(patchRes.message).not.toContain(shortToken);
    }

    const resolved = resolveQuotaBridgeTokenState(base, { quotaBridge: { token: shortToken } }, undefined);
    expect(resolved).toEqual({
      info: {
        configured: false,
        source: "none",
        readOnly: false,
      },
      effectiveToken: undefined,
    });
    expect(JSON.stringify(resolved.info)).not.toContain(shortToken);
  })
    .example(["tok_" + "a".repeat(27)])
    .example(["short-token-1234"]),
);

const optionalValidTokenGen = gen.oneOf(gen.constant<string | undefined>(undefined), validTokenGen);

propTest(
  "resolveQuotaBridgeTokenState validates, masks, and enforces env > storage > config > none precedence for >=32-char tokens",
  property(
    optionalValidTokenGen,
    optionalValidTokenGen,
    optionalValidTokenGen,
    (envToken, storageToken, configToken) => {
      const base = parseBasePluginSettings(configToken ? { quotaBridge: { token: configToken } } : {});
      expect(base.configQuotaToken).toBe(configToken);

      const overrides = storageToken ? { quotaBridge: { token: storageToken } } : {};
      const publicOverrides = toPublicOverrides(overrides);
      if (storageToken) {
        expect(publicOverrides.quotaBridge?.hasTokenOverride).toBe(true);
        expect(JSON.stringify(publicOverrides)).not.toContain(storageToken);
      }

      const resolved = resolveQuotaBridgeTokenState(base, overrides, envToken);
      const serializedInfo = JSON.stringify(resolved.info);

      if (envToken) {
        expect(resolved.effectiveToken).toBe(envToken);
        expect(resolved.info).toEqual({
          configured: true,
          source: "env",
          readOnly: true,
          masked: `••••••••${envToken.slice(-4)}`,
        });
        expect(serializedInfo).not.toContain(envToken);
        const lockedPatch = applyPatchToOverrides({}, { quotaBridge: { token: envToken } }, () => envToken);
        expect(lockedPatch.ok).toBe(false);
        if (!lockedPatch.ok) expect(lockedPatch.code).toBe("token_env_locked");
      } else if (storageToken) {
        expect(resolved.effectiveToken).toBe(storageToken);
        expect(resolved.info).toEqual({
          configured: true,
          source: "storage",
          readOnly: false,
          masked: `••••••••${storageToken.slice(-4)}`,
        });
        expect(serializedInfo).not.toContain(storageToken);
        const okPatch = applyPatchToOverrides({}, { quotaBridge: { token: storageToken } }, () => undefined);
        expect(okPatch.ok).toBe(true);
      } else if (configToken) {
        expect(resolved.effectiveToken).toBe(configToken);
        expect(resolved.info).toEqual({
          configured: true,
          source: "config",
          readOnly: false,
          masked: `••••••••${configToken.slice(-4)}`,
        });
        expect(serializedInfo).not.toContain(configToken);
      } else {
        expect(resolved).toEqual({
          info: {
            configured: false,
            source: "none",
            readOnly: false,
          },
          effectiveToken: undefined,
        });
      }
    },
  )
    .example([undefined, "s".repeat(28) + "1234", "c".repeat(28) + "9876"])
    .example(["e".repeat(28) + "abcd", "s".repeat(28) + "1234", "c".repeat(28) + "9876"])
    .example([undefined, undefined, "c".repeat(28) + "9876"])
    .example([undefined, undefined, undefined]),
);

function quotaErrorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

describe("AgyQuotaBridge pause gate, error callback, and closed suppression", () => {
  const BRIDGE_TEST_TOKEN = "t".repeat(40);
  const MISSING_BINARY_SENTINEL = ["__nonexistent", "binary", "for", "quota-bridge", "test__"].join("_");

  async function withMissingBinary<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.AGY_BIN;
    process.env.AGY_BIN = MISSING_BINARY_SENTINEL;
    try {
      return await run();
    } finally {
      if (previous === undefined) {
        delete process.env.AGY_BIN;
      } else {
        process.env.AGY_BIN = previous;
      }
    }
  }

  function authorize(): { readonly headers: Record<string, string> } {
    return { headers: { Authorization: `Bearer ${BRIDGE_TEST_TOKEN}` } };
  }

  test("fails closed with an HTTP 503 pause when getQuotaPauseReason throws synchronously", async () => {
    let versionCalls = 0;
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => {
        versionCalls += 1;
        return "1.6.0";
      },
      getQuotaPauseReason: () => {
        throw new Error("pause state unavailable");
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      const res = await fetch(handle.url, authorize());
      const body = (await res.json()) as { error?: string };
      expect(res.status).toBe(503);
      expect(body.error).toContain("paused");
      expect(versionCalls).toBe(0);
    } finally {
      await handle.close();
    }
  });

  test("fails closed with an HTTP 503 pause when getQuotaPauseReason rejects asynchronously", async () => {
    let versionCalls = 0;
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => {
        versionCalls += 1;
        return "1.6.0";
      },
      getQuotaPauseReason: async () => {
        throw new Error("pause state unavailable");
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      const res = await fetch(handle.url, authorize());
      expect(res.status).toBe(503);
      expect(versionCalls).toBe(0);
    } finally {
      await handle.close();
    }
  });

  test("reports quota fetch failures through onQuotaError and survives a throwing callback", async () => {
    const errors: unknown[] = [];
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => undefined,
      getQuotaPauseReason: () => undefined,
      onQuotaError: (err) => {
        errors.push(err);
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      await withMissingBinary(async () => {
        const res = await fetch(handle.url, authorize());
        expect(res.status).toBe(502);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(errors.length).toBe(1);
        expect(quotaErrorText(errors[0]).length).toBeGreaterThan(0);
      });
    } finally {
      await handle.close();
    }

    const throwingHandle = await startAgyQuotaBridge({
      getAgyVersion: () => undefined,
      getQuotaPauseReason: () => undefined,
      onQuotaError: () => {
        throw new Error("callback exploded");
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      await withMissingBinary(async () => {
        const res = await fetch(throwingHandle.url, authorize());
        expect(res.status).toBe(502);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    } finally {
      await throwingHandle.close();
    }
  });

  test("re-reads the live authMethod getter on every quota request", async () => {
    const getterCalls: Array<string | undefined> = [];
    let currentMethod: string | undefined = "oauth-personal";
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => undefined,
      authMethod: "oauth-business",
      getAuthMethod: () => {
        getterCalls.push(currentMethod);
        return currentMethod;
      },
      getQuotaPauseReason: () => undefined,
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    try {
      await withMissingBinary(async () => {
        const first = await fetch(handle.url, authorize());
        expect(first.status).toBe(502);
        currentMethod = "gemini-api-key";
        const second = await fetch(handle.url, authorize());
        expect(second.status).toBe(502);
        expect(getterCalls).toEqual(["oauth-personal", "gemini-api-key"]);
      });
    } finally {
      await handle.close();
    }
  });

  test("suppresses onQuotaError once the bridge is closed", async () => {
    const errors: unknown[] = [];
    let pauseCalls = 0;
    let releasePause: () => void = () => {};
    const pauseGate = new Promise<void>((resolve) => {
      releasePause = resolve;
    });
    const handle = await startAgyQuotaBridge({
      getAgyVersion: () => undefined,
      getQuotaPauseReason: async () => {
        pauseCalls += 1;
        await pauseGate;
        return undefined;
      },
      onQuotaError: (err) => {
        errors.push(err);
      },
      token: BRIDGE_TEST_TOKEN,
      port: 0,
      timeoutMs: 200,
      cacheTtlMs: 0,
    });
    await withMissingBinary(async () => {
      const pending = fetch(handle.url, authorize()).catch(() => undefined);
      for (let i = 0; i < 200 && pauseCalls === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(pauseCalls).toBe(1);
      await handle.close();
      releasePause();
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(errors).toEqual([]);
    });
  });
});

describe("TOS-5: agy usage failures trip the server breaker", () => {
  const QUOTA_429_FAILURE = "RESOURCE_EXHAUSTED (code 429) Individual quota reached";
  const TOS_403_FAILURE = "PERMISSION_DENIED (code 403): account disabled in this account for violation of Terms of Service";

  async function withFakeAgyBinary<T>(run: () => Promise<T>): Promise<T> {
    const previous = process.env.AGY_BIN;
    process.env.AGY_BIN = process.execPath;
    try {
      return await run();
    } finally {
      if (previous === undefined) {
        delete process.env.AGY_BIN;
      } else {
        process.env.AGY_BIN = previous;
      }
    }
  }

  // Seeds the real `agy usage` failure cache through the documented usage-runner seam, so the
  // plugin's unmodified quota fetch path throws this message without spawning a process.
  async function primeAgyUsageFailure(message: string): Promise<void> {
    clearAgyQuotaCache();
    await fetchAgyQuotaStructured({
      cacheTtlMs: 0,
      failureCacheTtlMs: 60_000,
      usageRunner: async () => {
        throw new Error(message);
      },
    }).catch(() => {});
  }

  test("an agy usage 429 failure through rpc.quota trips the breaker and returns the cooldown block", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({ options: { quotaBridge: { enabled: false } } });
    try {
      await withFakeAgyBinary(async () => {
        await primeAgyUsageFailure(QUOTA_429_FAILURE);
        const res = await harness.callRpc("quota");
        expect(isRpcError(res)).toBe(true);
        if (!isRpcError(res)) return;
        expect(res.name).toBe("quota_failed");
        expect(res.message).toContain("RESOURCE_EXHAUSTED");
        expect(res.data.kind).toBe("cooldown");
        expect(typeof res.data.untilMs).toBe("number");
        expect(res.data.untilMs).toBeGreaterThan(Date.now());

        const status = await harness.callRpc("status", { verbose: true });
        expect(status.block.kind).toBe("cooldown");
      });
    } finally {
      await harness.cleanup();
      clearAgyQuotaCache();
    }
  });

  test("an agy usage 403 ToS-disabled failure through rpc.quota returns the tos_disabled block", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const harness = await setupMockPlugin({ options: { quotaBridge: { enabled: false } } });
    try {
      await withFakeAgyBinary(async () => {
        await primeAgyUsageFailure(TOS_403_FAILURE);
        const res = await harness.callRpc("quota");
        expect(isRpcError(res)).toBe(true);
        if (!isRpcError(res)) return;
        expect(res.name).toBe("quota_failed");
        expect(res.message).toContain("Terms of Service");
        expect(res.data.kind).toBe("tos_disabled");
        expect(res.data.untilMs).toBeUndefined();
      });
    } finally {
      await harness.cleanup();
      clearAgyQuotaCache();
    }
  });

  test("a quota-bridge 429 failure trips the breaker through onQuotaError", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const token = "z".repeat(32) + "5150";
    const harness = await setupMockPlugin({ options: { quotaBridge: { enabled: true, port: 0, token } } });
    try {
      await withFakeAgyBinary(async () => {
        await primeAgyUsageFailure(QUOTA_429_FAILURE);
        const status = await harness.callRpc("status", { verbose: true });
        const url = status.summary.match(/http:\/\/127\.0\.0\.1:\d+\/quota/)?.[0];
        expect(typeof url).toBe("string");
        if (!url) return;

        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
        expect(res.status).toBe(502);
        await new Promise((resolve) => setTimeout(resolve, 50));

        const quota = await harness.callRpc("quota");
        expect(isRpcError(quota)).toBe(true);
        if (!isRpcError(quota)) return;
        expect(quota.data.kind).toBe("cooldown");
        expect(quota.message).toContain("global cooldown");
      });
    } finally {
      await harness.cleanup();
      clearAgyQuotaCache();
    }
  });
});

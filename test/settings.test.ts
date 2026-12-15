import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";

import plugin from "../src/index.js";
import { clearAgyQuotaCache, fetchAgyQuotaStructured } from "../src/binary.js";
import {
  isValidQuotaBridgeToken,
  QUOTA_BRIDGE_PORT_ENV,
  QUOTA_BRIDGE_TOKEN_ENV,
  startAgyQuotaBridge,
} from "../src/quota-bridge.js";
import { AGY_RPC_EVENT_TYPES, AgyRpc } from "../src/rpc.js";
import { AgySessionBridge } from "../src/session-bridge.js";
import {
  DEFAULT_EFFECTIVE_SETTINGS,
  SETTINGS_MIGRATED_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  applyPatchToOverrides,
  hasLegacyPluginOptions,
  importLegacyPluginOptions,
  mergeEffectiveSettings,
  mergeImportedOverrides,
  resolveQuotaBridgePortState,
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

async function getFreeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error("Could not allocate a free loopback port."));
      });
    });
  });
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
    websearch: {
      transform: async () => ({ dispose: async () => {} }),
    },
    tool: {
      transform: async () => ({ dispose: async () => {} }),
    },
    integration: {
      transform: async () => ({ dispose: async () => {} }),
      connection: { active: async () => undefined, resolve: async () => undefined, status: async () => {} },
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
const originalQuotaEnvPort = process.env[QUOTA_BRIDGE_PORT_ENV];

afterEach(() => {
  if (originalQuotaEnvToken === undefined) {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
  } else {
    process.env[QUOTA_BRIDGE_TOKEN_ENV] = originalQuotaEnvToken;
  }
  if (originalQuotaEnvPort === undefined) {
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
  } else {
    process.env[QUOTA_BRIDGE_PORT_ENV] = originalQuotaEnvPort;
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
      "quotaBridgePort",
      "availableMcpServers",
      "updatedAt",
    ]);
    expect(def.methods.getSettings.output.properties.effective.properties.quotaBridge.required).toEqual([
      "enabled",
      "port",
    ]);
    expect(def.methods.getSettings.output.properties.quotaBridgePort.properties.source.enum).toEqual([
      "env",
      "storage",
      "default",
    ]);
    expect(def.methods.updateSettings.output.required).toContain("requiresRefresh");
    expect(def.methods.updateSettings.output.required).toContain("changedKeys");
    expect(def.methods.updateSettings.errors.settings_error.properties.code.enum).toContain("token_env_locked");
    expect(def.methods.updateSettings.errors.settings_error.properties.code.enum).toContain("port_env_locked");
    expect(def.methods.updateSettings.errors.settings_error.properties.code.enum).toContain("invalid_port");
    expect(def.methods.resetSettings.input.properties.sections.items.enum).toContain("mcpForward");
    expect(def.events.settings_changed.schema.required).toContain("requiresRefresh");
    expect(def.events.settings_changed.schema.required).toContain("changedKeys");
  });
});

describe("server settings persistence and RPC handlers", () => {
  test("imports legacy opencode.json(c) options into storage once and reports the legacy notice", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const legacyToken = "l".repeat(32) + "4242";
    const harness = await setupMockPlugin({
      options: {
        tui: false,
        gui: false,
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: ["docs"], mcpDeny: ["blocked"] },
        mcpForward: { enabled: false, allow: ["remote-api"], deny: ["deny-me"] },
        skills: false,
        worktrees: false,
        authMethod: "oauth-personal",
        quotaBridge: { enabled: false, port: 43210, token: legacyToken },
      },
    });

    try {
      expect(harness.storageMap.get(SETTINGS_STORAGE_KEY)).toEqual({
        tui: { quotaIndicator: false, sidebar: false, commands: false },
        gui: { quotaPill: false, commands: false },
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: ["docs"], mcpDeny: ["blocked"] },
        skills: false,
        worktrees: false,
        quotaBridge: { enabled: false, port: 43210, token: legacyToken },
        authMethod: "oauth-personal",
        mcpForward: { enabled: false, allow: ["remote-api"], deny: ["deny-me"] },
      });
      expect(harness.storageMap.has(SETTINGS_MIGRATED_STORAGE_KEY)).toBe(true);

      const snap = await harness.callRpc("getSettings");
      expect(snap.effective).toEqual({
        tui: { quotaIndicator: false, sidebar: false, commands: false },
        gui: { quotaPill: false, commands: false },
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: ["docs"], mcpDeny: ["blocked"] },
        skills: false,
        worktrees: false,
        quotaBridge: { enabled: false, port: 43210 },
        authMethod: "oauth-personal",
        mcpForward: { enabled: false, allow: ["remote-api"], deny: ["deny-me"] },
      });
      expect(snap.overrides).toEqual({
        tui: { quotaIndicator: false, sidebar: false, commands: false },
        gui: { quotaPill: false, commands: false },
        updates: { autoCheck: false },
        codeMode: { enabled: false, mcpAllow: ["docs"], mcpDeny: ["blocked"] },
        skills: false,
        worktrees: false,
        quotaBridge: { enabled: false, port: 43210, hasTokenOverride: true },
        authMethod: "oauth-personal",
        mcpForward: { enabled: false, allow: ["remote-api"], deny: ["deny-me"] },
      });
      expect(snap.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••4242",
      });
      expect(snap.quotaBridgePort).toEqual({ port: 43210, source: "storage", readOnly: false });
      expect(snap.legacyOptionsNotice).toContain("were imported into Antigravity Settings");
      expect(JSON.stringify(snap)).not.toContain(legacyToken);

      const status = await harness.callRpc("status");
      expect(status.summary).toContain("Warning [config]");
      expect(status.summary).toContain("were imported into Antigravity Settings");
    } finally {
      await harness.cleanup();
    }
  });

  test("existing saved overrides win over imported legacy options", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const storedToken = "s".repeat(32) + "1111";
    const importedToken = "i".repeat(32) + "2222";
    const harness = await setupMockPlugin({
      options: {
        tui: { commands: false },
        quotaBridge: { token: importedToken, port: 43211 },
      },
      initialStorage: {
        [SETTINGS_STORAGE_KEY]: {
          tui: { commands: true },
          quotaBridge: { token: storedToken },
        },
      },
    });

    try {
      expect(harness.storageMap.get(SETTINGS_STORAGE_KEY)).toEqual({
        tui: { commands: true },
        quotaBridge: { token: storedToken, port: 43211 },
      });
      expect(harness.storageMap.has(SETTINGS_MIGRATED_STORAGE_KEY)).toBe(true);

      const snap = await harness.callRpc("getSettings");
      expect(snap.effective.tui.commands).toBe(true);
      expect(snap.effective.quotaBridge.port).toBe(43211);
      expect(snap.overrides).toEqual({
        tui: { commands: true },
        quotaBridge: { port: 43211, hasTokenOverride: true },
      });
      expect(snap.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••1111",
      });
      expect(snap.quotaBridgePort).toEqual({ port: 43211, source: "storage", readOnly: false });
      expect(JSON.stringify(snap)).not.toContain(storedToken);
      expect(JSON.stringify(snap)).not.toContain(importedToken);
    } finally {
      await harness.cleanup();
    }
  });

  test("legacy import is idempotent once the migration marker exists and keeps warning about stale options", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const dir = createTempWorkspace();
    const sharedStorage: Record<string, any> = {};

    const first = await setupMockPlugin({
      directory: dir,
      options: { skills: false, quotaBridge: { port: 43212 } },
      initialStorage: sharedStorage,
    });
    try {
      expect(first.storageMap.get(SETTINGS_STORAGE_KEY)).toEqual({
        skills: false,
        quotaBridge: { port: 43212 },
      });
      for (const [key, value] of first.storageMap.entries()) sharedStorage[key] = value;
    } finally {
      await first.cleanup();
    }

    const second = await setupMockPlugin({
      directory: dir,
      options: { worktrees: false, quotaBridge: { port: 43213 }, codeMode: { enabled: false } },
      initialStorage: sharedStorage,
    });
    try {
      expect(second.storageMap.get(SETTINGS_STORAGE_KEY)).toEqual({
        skills: false,
        quotaBridge: { port: 43212 },
      });
      const snap = await second.callRpc("getSettings");
      expect(snap.effective.skills).toBe(false);
      expect(snap.effective.worktrees).toBe(true);
      expect(snap.effective.codeMode.enabled).toBe(true);
      expect(snap.effective.quotaBridge.port).toBe(43212);
      expect(snap.legacyOptionsNotice).toContain("no longer read");

      const status = await second.callRpc("status");
      expect(status.summary).toContain("Warning [config]");
      expect(status.summary).toContain("no longer read");

      for (const [key, value] of second.storageMap.entries()) sharedStorage[key] = value;
    } finally {
      await second.cleanup();
    }

    const third = await setupMockPlugin({ directory: dir, options: {}, initialStorage: sharedStorage });
    try {
      const snap = await third.callRpc("getSettings");
      expect(snap.legacyOptionsNotice).toBeUndefined();
      const status = await third.callRpc("status");
      expect(status.summary).not.toContain("Warning [config]");
    } finally {
      await third.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    expect(hasLegacyPluginOptions({})).toBe(false);
    expect(hasLegacyPluginOptions(undefined)).toBe(false);
    expect(hasLegacyPluginOptions({ skills: false })).toBe(true);
    expect(DEFAULT_EFFECTIVE_SETTINGS).toEqual(mergeEffectiveSettings({}));
  });

  test("UI-only updates set requiresRefresh: false and resetSettings clears keys, sections, or all overrides", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const harness = await setupMockPlugin({
      initialStorage: {
        [SETTINGS_STORAGE_KEY]: {
          tui: { sidebar: true },
          gui: { quotaPill: true },
          quotaBridge: { enabled: false },
        },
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

  test("quotaBridge.port validates, clears to Auto, env-locks, and reconciles the live bridge", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    delete process.env[QUOTA_BRIDGE_PORT_ENV];
    const portA = await getFreeLoopbackPort();
    const portB = await getFreeLoopbackPort();
    expect(portA).not.toBe(portB);
    expect(resolveQuotaBridgePortState({}, undefined)).toEqual({
      info: { port: 0, source: "default", readOnly: false },
      effectivePort: 0,
    });
    expect(resolveQuotaBridgePortState({ quotaBridge: { port: portA } }, undefined)).toEqual({
      info: { port: portA, source: "storage", readOnly: false },
      effectivePort: portA,
    });
    expect(resolveQuotaBridgePortState({}, portB)).toEqual({
      info: { port: portB, source: "env", readOnly: true },
      effectivePort: portB,
    });
    const harness = await setupMockPlugin({});

    try {
      const initial = await harness.callRpc("getSettings");
      expect(initial.effective.quotaBridge).toEqual({ enabled: true, port: 0 });
      expect(initial.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });

      for (const invalid of [70000, 1.5, -1, "4800"]) {
        const bad = await harness.callRpc("updateSettings", { quotaBridge: { port: invalid } });
        expect(isRpcError(bad)).toBe(true);
        if (isRpcError(bad)) expect(bad.data.code).toBe("invalid_port");
      }

      const pinned = await harness.callRpc("updateSettings", { quotaBridge: { port: portA } });
      expect(isRpcError(pinned)).toBe(false);
      expect(pinned.changedKeys).toEqual(["quotaBridge.port"]);
      expect(pinned.effective.quotaBridge).toEqual({ enabled: true, port: portA });
      expect(pinned.quotaBridgePort).toEqual({ port: portA, source: "storage", readOnly: false });
      expect(pinned.overrides.quotaBridge).toEqual({ port: portA });
      const pinnedStatus = await harness.callRpc("status", { verbose: true });
      expect(pinnedStatus.summary).toContain(`http://127.0.0.1:${portA}/quota`);

      const repinned = await harness.callRpc("updateSettings", { quotaBridge: { port: portB } });
      expect(repinned.quotaBridgePort).toEqual({ port: portB, source: "storage", readOnly: false });
      const repinnedStatus = await harness.callRpc("status", { verbose: true });
      expect(repinnedStatus.summary).toContain(`http://127.0.0.1:${portB}/quota`);
      expect(repinnedStatus.summary).not.toContain(`http://127.0.0.1:${portA}/quota`);

      const auto = await harness.callRpc("updateSettings", { quotaBridge: { port: 0 } });
      expect(auto.effective.quotaBridge.port).toBe(0);
      expect(auto.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });
      expect(auto.overrides.quotaBridge).toBeUndefined();

      const rePinned = await harness.callRpc("updateSettings", { quotaBridge: { port: portA } });
      expect(rePinned.effective.quotaBridge.port).toBe(portA);
      const cleared = await harness.callRpc("updateSettings", { quotaBridge: { port: null } });
      expect(cleared.effective.quotaBridge.port).toBe(0);
      expect(cleared.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });

      process.env[QUOTA_BRIDGE_PORT_ENV] = String(portB);
      const envSnap = await harness.callRpc("getSettings");
      expect(envSnap.effective.quotaBridge.port).toBe(portB);
      expect(envSnap.quotaBridgePort).toEqual({ port: portB, source: "env", readOnly: true });
      const locked = await harness.callRpc("updateSettings", { quotaBridge: { port: portA } });
      expect(isRpcError(locked)).toBe(true);
      if (isRpcError(locked)) expect(locked.data.code).toBe("port_env_locked");

      process.env[QUOTA_BRIDGE_PORT_ENV] = "not-a-port";
      const ignoredEnv = await harness.callRpc("getSettings");
      expect(ignoredEnv.quotaBridgePort).toEqual({ port: 0, source: "default", readOnly: false });
    } finally {
      delete process.env[QUOTA_BRIDGE_PORT_ENV];
      await harness.cleanup();
    }
  });

  test("masks quotaBridge.token with env > storage > none precedence and never leaks raw secrets", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const storageToken = "s".repeat(32) + "4321";

    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });

    try {
      const snap1 = await harness.callRpc("getSettings");
      expect(snap1.quotaBridgeToken).toEqual({
        configured: false,
        source: "none",
        readOnly: false,
      });

      const shortErr = await harness.callRpc("updateSettings", { quotaBridge: { token: "too-short" } });
      expect(isRpcError(shortErr)).toBe(true);
      if (isRpcError(shortErr)) {
        expect(shortErr.name).toBe("settings_error");
        expect(shortErr.data.code).toBe("invalid_token");
      }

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

      const cleared = await harness.callRpc("updateSettings", { quotaBridge: { token: null } });
      expect(cleared.quotaBridgeToken).toEqual({
        configured: false,
        source: "none",
        readOnly: false,
      });
      expect(cleared.overrides.quotaBridge).toEqual({ enabled: false });
    } finally {
      await harness.cleanup();
    }

    // A legacy opencode.json(c) token is imported into storage; no "config" source remains.
    const legacyToken = "c".repeat(32) + "9876";
    const legacyHarness = await setupMockPlugin({
      options: { quotaBridge: { enabled: false, token: legacyToken } },
    });
    try {
      const snap = await legacyHarness.callRpc("getSettings");
      expect(snap.quotaBridgeToken).toEqual({
        configured: true,
        source: "storage",
        readOnly: false,
        masked: "••••••••9876",
      });
      expect(snap.legacyOptionsNotice).toBeDefined();
      expect(JSON.stringify(snap)).not.toContain(legacyToken);
    } finally {
      await legacyHarness.cleanup();
    }

    const envToken = "e".repeat(32) + "abcd";
    process.env[QUOTA_BRIDGE_TOKEN_ENV] = envToken;
    const lockedHarness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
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
    const harness = await setupMockPlugin({});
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
      initialStorage: {
        [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false, token } },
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
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
      mcpConfigEntries: [
        ["code", { type: "local", command: ["node", "code.mjs"] }],
        ["opencode-skill", { type: "local", command: ["node", "skill.mjs"] }],
        ["opencode-worktree", { type: "local", command: ["node", "wt.mjs"] }],
        ["opencode-subagent", { type: "local", command: ["node", "sub.mjs"] }],
        ["filesystem", { type: "local", command: ["npx", "mcp-fs"] }],
        ["no-cm", { type: "local", command: ["npx", "mcp-nocm"], codemode: false }],
        ["remote-api", { type: "remote", url: "https://example.com/mcp" }],
        ["oauth-remote", { type: "remote", url: "https://oauth.example.com/mcp", oauth: true }],
        ["remote-no-cm", { type: "remote", url: "https://nocm.example.com/mcp", codemode: false }],
        ["bad-remote", { type: "remote", url: "ftp://example.com/mcp" }],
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
      expect(names).toEqual(["bad-remote", "disabled-srv", "filesystem", "live-only", "no-cm", "oauth-remote", "remote-api", "remote-no-cm"]);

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
        codeModeEligible: true,
        forwardEligible: true,
      });
      expect(byName.get("oauth-remote")).toEqual({
        name: "oauth-remote",
        type: "remote",
        status: "unknown",
        codeModeEligible: true,
        forwardEligible: false,
      });
      expect(byName.get("remote-no-cm")).toEqual({
        name: "remote-no-cm",
        type: "remote",
        status: "unknown",
        codemode: false,
        codeModeEligible: false,
        forwardEligible: true,
      });
      expect(byName.get("bad-remote")).toEqual({
        name: "bad-remote",
        type: "remote",
        status: "unknown",
        codeModeEligible: false,
        forwardEligible: false,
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
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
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

  test("a saved authMethod override of \"\" wins over an imported legacy authMethod at startup", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    const prevAcpAuth = process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTIGRAVITY_ACP_AUTH_METHOD;
    const harness = await setupMockPlugin({
      options: { authMethod: "gemini-api-key", quotaBridge: { enabled: false } },
      initialStorage: { [SETTINGS_STORAGE_KEY]: { authMethod: "" } },
    });
    try {
      const snap = await harness.callRpc("getSettings");
      expect(snap.effective.authMethod).toBe("");
      expect(snap.overrides.authMethod).toBe("");
      expect(snap.legacyOptionsNotice).toBeDefined();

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
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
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
  test("rejects padded, whitespace-only, and short tokens in legacy options, storage, and update patches", async () => {
    delete process.env[QUOTA_BRIDGE_TOKEN_ENV];
    const valid = "v".repeat(40);
    const padded = `  ${valid}  `;

    expect(isValidQuotaBridgeToken(valid)).toBe(true);
    expect(isValidQuotaBridgeToken("v".repeat(31))).toBe(false);
    expect(isValidQuotaBridgeToken(" ".repeat(40))).toBe(false);
    expect(isValidQuotaBridgeToken(padded)).toBe(false);
    expect(isValidQuotaBridgeToken(`${valid}  `)).toBe(false);
    expect(isValidQuotaBridgeToken(undefined)).toBe(false);

    const paddedImport = importLegacyPluginOptions({ quotaBridge: { token: padded } });
    expect(paddedImport.imported.quotaBridge).toBeUndefined();
    expect(paddedImport.warnings.some((warning) => warning.includes("quotaBridge.token"))).toBe(true);
    const validImport = importLegacyPluginOptions({ quotaBridge: { token: valid } });
    expect(validImport.imported.quotaBridge).toEqual({ token: valid });
    expect(validImport.warnings).toEqual([]);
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

    const state = resolveQuotaBridgeTokenState({ quotaBridge: { token: padded } }, undefined);
    expect(state.info).toEqual({ configured: false, source: "none", readOnly: false });
    expect(state.effectiveToken).toBeUndefined();
  });

  test("a short or padded OPENCODE_AGY_QUOTA_BRIDGE_TOKEN is ignored instead of locking quotaBridge.token", async () => {
    const storageToken = "s".repeat(40);
    for (const envValue of ["short-env-token", `${"e".repeat(40)}  `, " ".repeat(40)]) {
      process.env[QUOTA_BRIDGE_TOKEN_ENV] = envValue;
      const harness = await setupMockPlugin({
        initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
      });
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
  "legacy option import and token validation reject tokens shorter than 32 chars without leaking raw text",
  property(shortTokenGen, (shortToken) => {
    expect(shortToken.trim().length).toBeLessThan(32);

    const legacy = importLegacyPluginOptions({ quotaBridge: { token: shortToken } });
    expect(legacy.imported.quotaBridge).toBeUndefined();
    expect(legacy.warnings.some((warning) => warning.includes("quotaBridge.token"))).toBe(true);
    expect(JSON.stringify(legacy.warnings)).not.toContain(shortToken);

    const sanitized = sanitizeStoredOverrides({ quotaBridge: { token: shortToken } });
    expect(sanitized.quotaBridge?.token).toBeUndefined();

    const patchRes = applyPatchToOverrides({}, { quotaBridge: { token: shortToken } }, () => undefined);
    expect(patchRes.ok).toBe(false);
    if (!patchRes.ok) {
      expect(patchRes.code).toBe("invalid_token");
      expect(patchRes.message).not.toContain(shortToken);
    }

    const resolved = resolveQuotaBridgeTokenState({ quotaBridge: { token: shortToken } }, undefined);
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
  "legacy option import plus resolveQuotaBridgeTokenState enforces env > storage > none precedence for >=32-char tokens",
  property(
    optionalValidTokenGen,
    optionalValidTokenGen,
    optionalValidTokenGen,
    (envToken, storageToken, legacyToken) => {
      const { imported, warnings } = importLegacyPluginOptions(
        legacyToken ? { quotaBridge: { token: legacyToken } } : {},
      );
      expect(imported.quotaBridge?.token).toBe(legacyToken);
      if (!legacyToken) expect(warnings).toEqual([]);

      const storedOverrides = mergeImportedOverrides(
        storageToken ? { quotaBridge: { token: storageToken } } : {},
        imported,
      );
      const effectiveToken = envToken ?? storageToken ?? legacyToken;
      const publicOverrides = toPublicOverrides(storedOverrides);
      if (effectiveToken && !envToken) {
        expect(publicOverrides.quotaBridge?.hasTokenOverride).toBe(true);
        expect(JSON.stringify(publicOverrides)).not.toContain(effectiveToken);
      }

      const resolved = resolveQuotaBridgeTokenState(storedOverrides, envToken);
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
      } else if (effectiveToken) {
        expect(resolved.effectiveToken).toBe(effectiveToken);
        expect(resolved.info).toEqual({
          configured: true,
          source: "storage",
          readOnly: false,
          masked: `••••••••${effectiveToken.slice(-4)}`,
        });
        expect(serializedInfo).not.toContain(effectiveToken);
        const okPatch = applyPatchToOverrides({}, { quotaBridge: { token: effectiveToken } }, () => undefined);
        expect(okPatch.ok).toBe(true);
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
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });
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
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: false } } },
    });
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
    const harness = await setupMockPlugin({
      initialStorage: { [SETTINGS_STORAGE_KEY]: { quotaBridge: { enabled: true, token } } },
    });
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

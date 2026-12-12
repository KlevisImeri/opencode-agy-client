import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { AgySessionBridge, type BridgeContext } from "../src/session-bridge.js";

const COOLDOWN_KEY = "opencode-agy-client:cooldowns:v1";
const TOS_DISABLED_ERROR =
  "Google Antigravity is disabled in this account for violation of Terms of Service (code 403)";

type CooldownBucket = "none" | "gemini" | "global";
type ModelID = "gemini-4-neon" | "claude-sonnet-4-6";
type SessionID = "s1" | "s2";
type ConnID = "conn-a" | "conn-b";

interface CooldownApp {
  readonly store: Map<string, unknown>;
  bridge: AgySessionBridge;
  activeConnId: ConnID;
  activeCooldownBucket: CooldownBucket;
  tosLatchedForConn: ConnID | null;
  tosTriggerInFlight: number;
  procSpawns: number;
  procSpawnsDuringCooldown: number;
  procSpawnsDuringTos: number;
  bypassedRequests: number;
  tosBypassedRequests: number;
  tosClearedWithoutIdentityChange: boolean;
  tosRemainedAfterIdentitySwitch: boolean;
  readonly inFlightUncoveredBySession: Map<string, number>;
  readonly inFlightNonTosBySession: Map<string, number>;
}

interface CooldownSnapshot {
  readonly activeConnId: ConnID;
  readonly activeCooldownBucket: CooldownBucket;
  readonly tosLatchedForConn: ConnID | null;
  readonly procSpawnsDuringCooldown: number;
  readonly procSpawnsDuringTos: number;
  readonly bypassedRequests: number;
  readonly tosBypassedRequests: number;
  readonly tosClearedWithoutIdentityChange: boolean;
  readonly tosRemainedAfterIdentitySwitch: boolean;
}

type Action =
  | { readonly op: "seedAndReload"; readonly bucket: "gemini" | "global" }
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "clearCooldown" }
  | { readonly op: "triggerTosDisable"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "expireCooldownPast60s" }
  | { readonly op: "switchCredential"; readonly target: ConnID; readonly integrationID: "agy-client" | "other-provider" };

type Reply =
  | { readonly op: "seedAndReload"; readonly bucket: "gemini" | "global" }
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID; readonly rawFinish: string }
  | { readonly op: "clearCooldown" }
  | { readonly op: "triggerTosDisable"; readonly sessionID: SessionID; readonly modelID: ModelID; readonly rawFinish: string }
  | { readonly op: "expireCooldownPast60s"; readonly blockKind: string }
  | { readonly op: "switchCredential"; readonly target: ConnID; readonly integrationID: "agy-client" | "other-provider"; readonly blockKind: string };

function cooldownCovers(bucket: CooldownBucket, modelID: ModelID): boolean {
  if (bucket === "global") return true;
  if (bucket === "gemini") return modelID.includes("gemini");
  return false;
}

function makeBridgeContext(app: CooldownApp): BridgeContext {
  return {
    location: { directory: process.cwd() },
    storage: {
      async get(key: string): Promise<unknown> {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return app.store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        app.store.set(key, value);
      },
      async remove(key: string): Promise<void> {
        app.store.delete(key);
      },
    },
    session: {
      async get(): Promise<unknown> {
        return undefined;
      },
    },
    permission: {
      async assert(): Promise<void> {},
    },
    provider: {
      async reload(): Promise<void> {},
    },
    integration: {
      connection: {
        async active(integrationID: string): Promise<unknown> {
          if (integrationID !== "agy-client") return undefined;
          return { id: app.activeConnId, name: app.activeConnId };
        },
      },
      credential: {
        async resolve(connectionID: string): Promise<unknown> {
          return { credential: { type: "external", methodID: "oauth-personal", connectionID } };
        },
      },
    },
  } as unknown as BridgeContext;
}

function fakeCreateProc(app: CooldownApp) {
  return (options: { readonly env?: NodeJS.ProcessEnv }): any => {
    const sessionID = options?.env?.OPENCODE_SESSION_ID ?? "";
    if (!sessionID) {
      // Background catalog probe spawned by handleCredentialChanged — keep benign and silent.
      return {
        isClosed: true,
        dispose: async () => {},
        initialize: async () => ({ agentInfo: { version: "1.6.0" } }),
        authenticateIfConfigured: async () => false,
        withAuthRetry: async <T>(fn: () => Promise<T>): Promise<T> => await fn(),
        newSession: async () => ({ sessionId: "probe", models: { availableModels: [] } }),
        closeSession: async () => ({}),
        supportsCloseSession: () => true,
        supportsEmbeddedContext: () => true,
        supportsImage: () => true,
        supportsResumeSession: () => true,
        supportsForkSession: () => true,
      };
    }
    app.procSpawns += 1;
    if (app.activeCooldownBucket === "global" && app.tosTriggerInFlight === 0) {
      app.procSpawnsDuringCooldown += 1;
    } else if (
      app.activeCooldownBucket !== "none" &&
      app.tosTriggerInFlight === 0 &&
      (app.inFlightUncoveredBySession.get(sessionID) ?? 0) <= 0
    ) {
      app.procSpawnsDuringCooldown += 1;
    }
    if (
      app.tosLatchedForConn === app.activeConnId &&
      app.tosTriggerInFlight === 0 &&
      (app.inFlightNonTosBySession.get(sessionID) ?? 0) <= 0
    ) {
      app.procSpawnsDuringTos += 1;
    }
    const throwTos = app.tosTriggerInFlight > 0;
    return {
      isClosed: true,
      dispose: async () => {},
      initialize: async () => {
        throw new Error(throwTos ? TOS_DISABLED_ERROR : "fake-proc-called");
      },
    };
  };
}

function makeBridge(app: CooldownApp): AgySessionBridge {
  return new AgySessionBridge(makeBridgeContext(app), process.cwd(), {
    codeMode: { enabled: false },
    disableHandover: true,
    createProc: fakeCreateProc(app),
  });
}

function seedCooldown(store: Map<string, unknown>, bucket: "gemini" | "global"): void {
  store.set(COOLDOWN_KEY, {
    [bucket]: { until: Date.now() + 600_000, reason: "RESOURCE_EXHAUSTED (code 429)" },
  });
}

const cooldownHost = host<CooldownApp, Action, Reply, CooldownSnapshot>({
  open() {
    const store = new Map<string, unknown>();
    const app: CooldownApp = {
      store,
      bridge: undefined as unknown as AgySessionBridge,
      activeConnId: "conn-a",
      activeCooldownBucket: "none",
      tosLatchedForConn: null,
      tosTriggerInFlight: 0,
      procSpawns: 0,
      procSpawnsDuringCooldown: 0,
      procSpawnsDuringTos: 0,
      bypassedRequests: 0,
      tosBypassedRequests: 0,
      tosClearedWithoutIdentityChange: false,
      tosRemainedAfterIdentitySwitch: false,
      inFlightUncoveredBySession: new Map(),
      inFlightNonTosBySession: new Map(),
    };
    app.bridge = makeBridge(app);
    return app;
  },
  async act(app, action): Promise<Reply> {
    if (action.op === "seedAndReload") {
      await app.bridge.disposeAll({ allowHandover: false });
      seedCooldown(app.store, action.bucket);
      app.activeCooldownBucket = action.bucket;
      app.tosLatchedForConn = null;
      app.bridge = makeBridge(app);
      return { op: "seedAndReload", bucket: action.bucket };
    }

    if (action.op === "clearCooldown") {
      await app.bridge.disposeAll({ allowHandover: false });
      app.store.delete(COOLDOWN_KEY);
      app.activeCooldownBucket = "none";
      app.tosLatchedForConn = null;
      app.bridge = makeBridge(app);
      return { op: "clearCooldown" };
    }

    if (action.op === "triggerTosDisable") {
      const connAtStart = app.activeConnId;
      app.tosTriggerInFlight += 1;
      let rawFinish = "missing_finish";
      try {
        const result = await app.bridge.createLanguageModel(action.modelID).doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
          headers: {
            "x-opencode-request-kind": "primary",
            "x-opencode-session-id": action.sessionID,
          },
        } as any);
        const reader = result.stream.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
        }
      } catch {
        rawFinish = "error";
      } finally {
        app.tosTriggerInFlight -= 1;
      }
      if (app.bridge.getTosDisabledState() && app.activeConnId === connAtStart) {
        app.tosLatchedForConn = connAtStart;
        app.activeCooldownBucket = "global";
      }
      return { op: "triggerTosDisable", sessionID: action.sessionID, modelID: action.modelID, rawFinish };
    }

    if (action.op === "expireCooldownPast60s") {
      // Simulate >60s passing so the 60s global/bucket cooldown expires while the ToS latch must stay active.
      const map = (app.bridge as any).cooldownsByBucket as Map<string, { until: number; reason: string }>;
      for (const [bucket, entry] of map.entries()) {
        map.set(bucket, { ...entry, until: Date.now() - 1_000 });
      }
      app.store.delete(COOLDOWN_KEY);
      app.activeCooldownBucket = "none";
      const block = app.bridge.getGlobalBlockState();
      if (app.tosLatchedForConn === app.activeConnId && block.kind !== "tos_disabled") {
        app.tosClearedWithoutIdentityChange = true;
      }
      return { op: "expireCooldownPast60s", blockKind: block.kind };
    }

    if (action.op === "switchCredential") {
      if (action.integrationID === "other-provider") {
        await app.bridge.handleCredentialChanged("other-provider");
        const block = app.bridge.getGlobalBlockState();
        if (app.tosLatchedForConn === app.activeConnId && block.kind !== "tos_disabled") {
          app.tosClearedWithoutIdentityChange = true;
        }
        return { op: "switchCredential", target: action.target, integrationID: action.integrationID, blockKind: block.kind };
      }
      const prevConn = app.activeConnId;
      app.activeConnId = action.target;
      await app.bridge.handleCredentialChanged("agy-client");
      const block = app.bridge.getGlobalBlockState();
      if (action.target !== prevConn || block.kind === "none") {
        app.tosLatchedForConn = null;
        app.activeCooldownBucket = "none";
      }
      if (action.target !== prevConn && app.tosTriggerInFlight === 0 && app.bridge.getTosDisabledState() !== undefined) {
        app.tosRemainedAfterIdentitySwitch = true;
      }
      return { op: "switchCredential", target: action.target, integrationID: action.integrationID, blockKind: block.kind };
    }

    const coveredAtStart = cooldownCovers(app.activeCooldownBucket, action.modelID);
    const tosActiveAtStart = app.tosLatchedForConn === app.activeConnId;
    if (!coveredAtStart) {
      app.inFlightUncoveredBySession.set(
        action.sessionID,
        (app.inFlightUncoveredBySession.get(action.sessionID) ?? 0) + 1,
      );
    }
    if (!tosActiveAtStart) {
      app.inFlightNonTosBySession.set(
        action.sessionID,
        (app.inFlightNonTosBySession.get(action.sessionID) ?? 0) + 1,
      );
    }
    let rawFinish = "missing_finish";
    try {
      const result = await app.bridge.createLanguageModel(action.modelID).doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
        headers: {
          "x-opencode-request-kind": "primary",
          "x-opencode-session-id": action.sessionID,
        },
      } as any);
      const reader = result.stream.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
      }
    } catch {
      rawFinish = "error";
    } finally {
      if (!coveredAtStart) {
        const remaining = (app.inFlightUncoveredBySession.get(action.sessionID) ?? 0) - 1;
        if (remaining <= 0) {
          app.inFlightUncoveredBySession.delete(action.sessionID);
        } else {
          app.inFlightUncoveredBySession.set(action.sessionID, remaining);
        }
      }
      if (!tosActiveAtStart) {
        const remaining = (app.inFlightNonTosBySession.get(action.sessionID) ?? 0) - 1;
        if (remaining <= 0) {
          app.inFlightNonTosBySession.delete(action.sessionID);
        } else {
          app.inFlightNonTosBySession.set(action.sessionID, remaining);
        }
      }
    }
    const coveredAtEnd = cooldownCovers(app.activeCooldownBucket, action.modelID);
    const tosActiveAtEnd = app.tosLatchedForConn === app.activeConnId;
    if (
      coveredAtStart &&
      coveredAtEnd &&
      rawFinish !== "circuit_open" &&
      rawFinish !== "tos_disabled" &&
      rawFinish !== "plugin_disposed"
    ) {
      app.bypassedRequests += 1;
    }
    if (
      tosActiveAtStart &&
      tosActiveAtEnd &&
      rawFinish !== "tos_disabled" &&
      rawFinish !== "circuit_open" &&
      rawFinish !== "plugin_disposed"
    ) {
      app.tosBypassedRequests += 1;
    }
    return { op: "sendPrompt", sessionID: action.sessionID, modelID: action.modelID, rawFinish };
  },
  observe(app): CooldownSnapshot {
    return {
      activeConnId: app.activeConnId,
      activeCooldownBucket: app.activeCooldownBucket,
      tosLatchedForConn: app.tosLatchedForConn,
      procSpawnsDuringCooldown: app.procSpawnsDuringCooldown,
      procSpawnsDuringTos: app.procSpawnsDuringTos,
      bypassedRequests: app.bypassedRequests,
      tosBypassedRequests: app.tosBypassedRequests,
      tosClearedWithoutIdentityChange: app.tosClearedWithoutIdentityChange,
      tosRemainedAfterIdentitySwitch: app.tosRemainedAfterIdentitySwitch,
    };
  },
  async close(app) {
    await app.bridge.disposeAll({ allowHandover: false });
  },
});

export default test<Action>({
  id: "cooldown-circuit-breaker",
  maxSteps: 12,
  concurrency: 2,
  hosts: { bridge: cooldownHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.bridge;
    if (snap.activeCooldownBucket === "none" && snap.tosLatchedForConn === null) {
      return [
        choice({ op: "seedAndReload", bucket: "gemini" }, 2),
        choice({ op: "seedAndReload", bucket: "global" }, 1),
        choice({ op: "triggerTosDisable", sessionID: "s1", modelID: "gemini-4-neon" }, 3),
      ];
    }
    const options: Choice<Action>[] = [];
    for (const sessionID of ["s1", "s2"] as const) {
      for (const modelID of ["gemini-4-neon", "claude-sonnet-4-6"] as const) {
        const blocked = snap.tosLatchedForConn !== null || cooldownCovers(snap.activeCooldownBucket, modelID);
        options.push(choice({ op: "sendPrompt", sessionID, modelID }, blocked ? 3 : 1));
      }
    }
    if (snap.tosLatchedForConn !== null) {
      options.push(choice({ op: "expireCooldownPast60s" }, 3));
      const otherConn: ConnID = snap.activeConnId === "conn-a" ? "conn-b" : "conn-a";
      options.push(choice({ op: "switchCredential", target: snap.activeConnId, integrationID: "other-provider" }, 2));
      options.push(choice({ op: "switchCredential", target: otherConn, integrationID: "agy-client" }, 2));
    }
    options.push(choice({ op: "clearCooldown" }, 1));
    return options;
  },
  async act(w, action) {
    w.hosts.bridge.send(action);
  },
  check(w) {
    const snap = w.snapshots.bridge;
    assert(
      snap.bypassedRequests === 0,
      "cooldown-blocks-all-covered-requests",
      `${snap.bypassedRequests} covered request(s) bypassed the active ${snap.activeCooldownBucket} cooldown`,
    );
    assert(
      snap.procSpawnsDuringCooldown === 0,
      "no-proc-spawn-during-cooldown",
      `${snap.procSpawnsDuringCooldown} ACP process spawn(s) started while covered by the active ${snap.activeCooldownBucket} cooldown`,
    );
    assert(
      snap.tosBypassedRequests === 0,
      "tos-latch-blocks-all-requests",
      `${snap.tosBypassedRequests} request(s) bypassed the active ToS disable latch`,
    );
    assert(
      snap.procSpawnsDuringTos === 0,
      "no-proc-spawn-during-tos-latch",
      `${snap.procSpawnsDuringTos} ACP process spawn(s) started while ToS disable latch was active`,
    );
    assert(
      !snap.tosClearedWithoutIdentityChange,
      "tos-latch-survives-past-60s-cooldown",
      "ToS disable latch cleared without an auth identity change",
    );
    assert(
      !snap.tosRemainedAfterIdentitySwitch,
      "tos-latch-clears-on-credential-switch",
      "ToS disable latch remained active after switching agy-client credentials",
    );
  },
});

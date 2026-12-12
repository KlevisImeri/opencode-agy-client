import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { AgySessionBridge, type BridgeContext } from "../src/session-bridge.js";

type ModelID = "gemini-4-neon" | "claude-sonnet-4-6";
type SessionID = "s1" | "s2" | "s3";

const TITLE_STORAGE_KEY_PREFIX = "opencode-agy-client:title:";

interface FakeProc {
  readonly id: number;
  readonly sessionID: string;
  isClosed: boolean;
  exitEmitted: boolean;
  disposed: boolean;
}

interface LifecycleApp {
  readonly store: Map<string, unknown>;
  bridge: AgySessionBridge;
  disposed: boolean;
  nextProcId: number;
  readonly liveProcs: Map<number, FakeProc>;
  maxConcurrentProcsPerSession: number;
  duplicateSpawnSession: string | null;
  activeForkCount: number;
  maxConcurrentForks: number;
  checkingRevertCommitAckFor: string | null;
  doubleResetOnRevert: boolean;
  readonly lockedTitles: Map<SessionID, string>;
  readonly titleSeqBySession: Map<SessionID, number>;
  readonly inFlightDeleteBySession: Map<SessionID, number>;
  lockedTitleLost: boolean;
  titleNotClearedOnDelete: boolean;
  hasDuplicateBatchBuffer: boolean;
}

interface LifecycleSnapshot {
  readonly liveCount: number;
  readonly liveBySession: { readonly s1: number; readonly s2: number; readonly s3: number };
  readonly maxConcurrentProcsPerSession: number;
  readonly duplicateSpawnSession: string | null;
  readonly maxConcurrentForks: number;
  readonly doubleResetOnRevert: boolean;
  readonly lockedTitleLost: boolean;
  readonly titleNotClearedOnDelete: boolean;
  readonly hasDuplicateBatchBuffer: boolean;
  readonly disposed: boolean;
}

type Action =
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID }
  | { readonly op: "reset"; readonly sessionID: SessionID }
  | { readonly op: "interrupt"; readonly sessionID: SessionID }
  | { readonly op: "crashProc"; readonly sessionID: SessionID }
  | { readonly op: "forkSession"; readonly parentID: "s1"; readonly childID: "s3" }
  | { readonly op: "renameSession"; readonly sessionID: SessionID; readonly title: string }
  | { readonly op: "stageRevert"; readonly sessionID: SessionID }
  | { readonly op: "commitRevert"; readonly sessionID: SessionID }
  | { readonly op: "deleteSession"; readonly sessionID: SessionID }
  | { readonly op: "sendSubagentBatch"; readonly sessionID: "s1"; readonly childID: "child-1" | "child-2" }
  | { readonly op: "dispose" };

type Reply =
  | { readonly op: "sendPrompt"; readonly sessionID: SessionID; readonly modelID: ModelID; readonly rawFinish: string }
  | { readonly op: "reset"; readonly sessionID: SessionID }
  | { readonly op: "interrupt"; readonly sessionID: SessionID }
  | { readonly op: "crashProc"; readonly sessionID: SessionID; readonly crashed: boolean }
  | { readonly op: "forkSession"; readonly parentID: "s1"; readonly childID: "s3" }
  | { readonly op: "renameSession"; readonly sessionID: SessionID; readonly title: string }
  | { readonly op: "stageRevert"; readonly sessionID: SessionID }
  | { readonly op: "commitRevert"; readonly sessionID: SessionID }
  | { readonly op: "deleteSession"; readonly sessionID: SessionID }
  | { readonly op: "sendSubagentBatch"; readonly sessionID: "s1"; readonly childID: "child-1" | "child-2"; readonly rawFinish: string }
  | { readonly op: "dispose" };

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeBridgeContext(store: Map<string, unknown>): BridgeContext {
  return {
    location: { directory: process.cwd() },
    storage: {
      async get(key: string): Promise<unknown> {
        await yieldTick();
        return store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        store.set(key, value);
      },
      async remove(key: string): Promise<void> {
        store.delete(key);
      },
    },
    session: {
      async get(): Promise<unknown> {
        return undefined;
      },
    },
    skill: {
      async list(): Promise<unknown> {
        // Exercises async hasManualOpenCodeSkills delay racing startLock/dispose.
        await yieldTick();
        return [];
      },
    },
    permission: {
      async assert(): Promise<void> {},
    },
    provider: {
      async reload(): Promise<void> {},
    },
  } as unknown as BridgeContext;
}

function makeFakeSubagentBroker() {
  return {
    isEnabled: true,
    hasActiveRuns: () => false,
    ownsChildSession: (_parentID: string, childID: string) => childID.startsWith("child-"),
    hasOtherActiveRuns: (_parentID: string, completedIds: readonly string[]) => !completedIds.includes("child-pending"),
    consumeSettledChildIds: () => new Set<string>(),
    async buildMcpServer() {
      return undefined;
    },
    async revokeSession() {},
    getStatusInfo: () => undefined,
  };
}

function fakeCreateProc(app: LifecycleApp) {
  return (options: any): any => {
    const id = ++app.nextProcId;
    const sessionID: string = options.env?.OPENCODE_SESSION_ID ?? "";
    const initial = options ?? {};
    const handlers: any = {
      onUpdate: initial.onUpdate,
      onPermissionRequest: initial.onPermissionRequest,
      onElicitationRequest: initial.onElicitationRequest,
      onExit: initial.onExit,
    };

    const proc: FakeProc & Record<string, any> = {
      id,
      sessionID,
      isClosed: false,
      exitEmitted: false,
      disposed: false,

      agentVersion: undefined,

      supportsEmbeddedContext(): boolean {
        return true;
      },
      supportsImage(): boolean {
        return true;
      },
      supportsResumeSession(): boolean {
        return true;
      },
      supportsForkSession(): boolean {
        return true;
      },
      supportsCloseSession(): boolean {
        return true;
      },

      async initialize(): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { agentInfo: { version: "1.6.0" } };
      },
      async authenticateIfConfigured(): Promise<boolean> {
        return false;
      },
      async withAuthRetry<T>(fn: () => Promise<T>): Promise<T> {
        return await fn();
      },
      async newSession(): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { sessionId: `acp-${id}`, models: { currentModelId: "gemini-4-neon" } };
      },
      async resumeSession(sessionId: string): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { sessionId: `acp-${id}`, models: { currentModelId: "gemini-4-neon" }, resumedFrom: sessionId };
      },
      async forkSession(sessionId: string): Promise<any> {
        app.activeForkCount += 1;
        app.maxConcurrentForks = Math.max(app.maxConcurrentForks, app.activeForkCount);
        try {
          await yieldTick();
          if (proc.isClosed) throw new Error("proc closed");
          return { sessionId: `acp-fork-${id}`, models: { currentModelId: "gemini-4-neon" }, forkedFrom: sessionId };
        } finally {
          app.activeForkCount -= 1;
        }
      },
      async setConfigOption(): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return { configOptions: [] };
      },
      async setModel(): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        return {};
      },
      async prompt(_sessionId: string): Promise<any> {
        await yieldTick();
        if (proc.isClosed) throw new Error("proc closed");
        handlers.onUpdate?.(`acp-${id}`, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "pong" },
        });
        return { stopReason: "end_turn" };
      },
      notifyCancel(): void {},
      cancel(): void {},
      async closeSession(): Promise<any> {
        return {};
      },
      setMcpServers(servers: readonly unknown[]): void {
        proc.mcpServers = servers;
      },
      rebindHandlers(next: any): void {
        Object.assign(handlers, next);
      },
      async dispose(): Promise<void> {
        proc.disposed = true;
        proc.isClosed = true;
        app.liveProcs.delete(id);
        if (!proc.exitEmitted) {
          proc.exitEmitted = true;
          handlers.onExit?.(0, null, "");
        }
      },
      crash(): void {
        proc.isClosed = true;
        app.liveProcs.delete(id);
        if (!proc.exitEmitted) {
          proc.exitEmitted = true;
          handlers.onExit?.(1, null, "simulated crash");
        }
      },
    };

    app.liveProcs.set(id, proc);
    let countForSession = 0;
    for (const live of app.liveProcs.values()) {
      if (live.sessionID === sessionID) countForSession += 1;
    }
    app.maxConcurrentProcsPerSession = Math.max(app.maxConcurrentProcsPerSession, countForSession);
    if (countForSession > 1) app.duplicateSpawnSession = sessionID;
    return proc;
  };
}

const lifecycleHost = host<LifecycleApp, Action, Reply, LifecycleSnapshot>({
  open() {
    const store = new Map<string, unknown>();
    const app: LifecycleApp = {
      store,
      bridge: undefined as unknown as AgySessionBridge,
      disposed: false,
      nextProcId: 0,
      liveProcs: new Map(),
      maxConcurrentProcsPerSession: 0,
      duplicateSpawnSession: null,
      activeForkCount: 0,
      maxConcurrentForks: 0,
      checkingRevertCommitAckFor: null,
      doubleResetOnRevert: false,
      lockedTitles: new Map(),
      titleSeqBySession: new Map(),
      inFlightDeleteBySession: new Map(),
      lockedTitleLost: false,
      titleNotClearedOnDelete: false,
      hasDuplicateBatchBuffer: false,
    };
    const bridge = new AgySessionBridge(makeBridgeContext(store), process.cwd(), {
      codeMode: { enabled: false },
      disableHandover: true,
      subagentBroker: makeFakeSubagentBroker() as any,
      createProc: fakeCreateProc(app),
    });
    const origResetSession = bridge.resetSession.bind(bridge);
    bridge.resetSession = (sessionID, options) => {
      if (app.checkingRevertCommitAckFor === sessionID && options?.reason === "Session reverted") {
        app.doubleResetOnRevert = true;
      }
      return origResetSession(sessionID, options);
    };
    app.bridge = bridge;
    return app;
  },
  async act(app, action) {
    if (action.op === "sendPrompt") {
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
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Session was deleted|plugin was disposed/i.test(msg)) rawFinish = "aborted";
        else throw err;
      }
      return { op: "sendPrompt", sessionID: action.sessionID, modelID: action.modelID, rawFinish };
    }

    if (action.op === "reset") {
      await app.bridge.resetSession(action.sessionID, { reason: "test reset" });
      return { op: "reset", sessionID: action.sessionID };
    }

    if (action.op === "interrupt") {
      await app.bridge.handleInterrupt(action.sessionID, "test interrupt");
      return { op: "interrupt", sessionID: action.sessionID };
    }

    if (action.op === "crashProc") {
      let crashed = false;
      for (const proc of app.liveProcs.values()) {
        if (proc.sessionID === action.sessionID) {
          (proc as any).crash();
          crashed = true;
          break;
        }
      }
      return { op: "crashProc", sessionID: action.sessionID, crashed };
    }

    if (action.op === "forkSession") {
      await app.bridge.handleSessionForked(action.childID, {
        parentID: action.parentID,
        boundary: { type: "through" },
      });
      return { op: "forkSession", parentID: action.parentID, childID: action.childID };
    }

    if (action.op === "renameSession") {
      const hadSession = ((app.bridge as any).sessions as Map<string, any>).has(action.sessionID);
      app.bridge.handleSessionRenamed(action.sessionID, action.title);
      app.titleSeqBySession.set(action.sessionID, (app.titleSeqBySession.get(action.sessionID) ?? 0) + 1);
      if (hadSession && !app.disposed && (app.inFlightDeleteBySession.get(action.sessionID) ?? 0) === 0) {
        app.lockedTitles.set(action.sessionID, action.title);
      }
      return { op: "renameSession", sessionID: action.sessionID, title: action.title };
    }

    if (action.op === "stageRevert") {
      app.bridge.markRevertStaged(action.sessionID, true);
      return { op: "stageRevert", sessionID: action.sessionID };
    }

    if (action.op === "commitRevert") {
      const s = (app.bridge as any).sessions.get(action.sessionID);
      const hadPendingAck = Boolean(s?.pendingRevertCommitAck);
      if (hadPendingAck) app.checkingRevertCommitAckFor = action.sessionID;
      try {
        await app.bridge.handleRevertCommitted(action.sessionID);
      } finally {
        if (app.checkingRevertCommitAckFor === action.sessionID) {
          app.checkingRevertCommitAckFor = null;
        }
      }
      return { op: "commitRevert", sessionID: action.sessionID };
    }

    if (action.op === "deleteSession") {
      const seqBefore = app.titleSeqBySession.get(action.sessionID) ?? 0;
      app.inFlightDeleteBySession.set(
        action.sessionID,
        (app.inFlightDeleteBySession.get(action.sessionID) ?? 0) + 1,
      );
      app.lockedTitles.delete(action.sessionID);
      try {
        await app.bridge.deleteSession(action.sessionID);
      } finally {
        const rem = (app.inFlightDeleteBySession.get(action.sessionID) ?? 0) - 1;
        if (rem <= 0) app.inFlightDeleteBySession.delete(action.sessionID);
        else app.inFlightDeleteBySession.set(action.sessionID, rem);
      }
      app.lockedTitles.delete(action.sessionID);
      if ((app.titleSeqBySession.get(action.sessionID) ?? 0) === seqBefore) {
        if (app.store.get(`${TITLE_STORAGE_KEY_PREFIX}${action.sessionID}`) !== undefined) {
          app.titleNotClearedOnDelete = true;
        }
      }
      return { op: "deleteSession", sessionID: action.sessionID };
    }

    if (action.op === "sendSubagentBatch") {
      const bgText = `<background-result kind="subagent" sessionID="${action.childID}" state="completed">done-${action.childID}</background-result>`;
      let rawFinish = "missing_finish";
      try {
        const result = await app.bridge.createLanguageModel("gemini-4-neon").doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: bgText }] }],
          headers: {
            "x-opencode-request-kind": "primary",
            "x-opencode-session-id": action.sessionID,
          },
        } as any);
        const reader = result.stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value?.type === "finish") rawFinish = String(value.finishReason?.raw ?? "unknown");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/Session was deleted|plugin was disposed/i.test(msg)) rawFinish = "aborted";
        else throw err;
      }
      return { op: "sendSubagentBatch", sessionID: action.sessionID, childID: action.childID, rawFinish };
    }

    app.disposed = true;
    await app.bridge.disposeAll({ allowHandover: false });
    return { op: "dispose" };
  },
  observe(app): LifecycleSnapshot {
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    for (const proc of app.liveProcs.values()) {
      if (proc.sessionID === "s1") s1 += 1;
      else if (proc.sessionID === "s2") s2 += 1;
      else if (proc.sessionID === "s3") s3 += 1;
    }
    if (!app.disposed) {
      for (const [sid, expectedTitle] of app.lockedTitles.entries()) {
        if ((app.inFlightDeleteBySession.get(sid) ?? 0) > 0) continue;
        const stored = app.store.get(`${TITLE_STORAGE_KEY_PREFIX}${sid}`) as { userRenamed?: string } | undefined;
        if (stored?.userRenamed !== expectedTitle) {
          app.lockedTitleLost = true;
        }
      }
    }
    const sessionsMap = (app.bridge as any).sessions as Map<string, any>;
    for (const s of sessionsMap.values()) {
      const buf = s?.bufferedBackgroundResults;
      if (Array.isArray(buf) && new Set(buf).size !== buf.length) {
        app.hasDuplicateBatchBuffer = true;
      }
    }
    return {
      liveCount: app.liveProcs.size,
      liveBySession: { s1, s2, s3 },
      maxConcurrentProcsPerSession: app.maxConcurrentProcsPerSession,
      duplicateSpawnSession: app.duplicateSpawnSession ?? null,
      maxConcurrentForks: app.maxConcurrentForks,
      doubleResetOnRevert: app.doubleResetOnRevert,
      lockedTitleLost: app.lockedTitleLost,
      titleNotClearedOnDelete: app.titleNotClearedOnDelete,
      hasDuplicateBatchBuffer: app.hasDuplicateBatchBuffer,
      disposed: app.disposed,
    };
  },
  async close(app) {
    await app.bridge.disposeAll({ allowHandover: false });
  },
});

export default test<Action>({
  id: "bridge-lifecycle",
  maxSteps: 18,
  concurrency: 3,
  hosts: { bridge: lifecycleHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.bridge;
    const options: Choice<Action>[] = [];
    for (const sessionID of ["s1", "s2", "s3"] as const) {
      for (const modelID of ["gemini-4-neon", "claude-sonnet-4-6"] as const) {
        options.push(choice({ op: "sendPrompt", sessionID, modelID }, sessionID === "s3" ? 2 : 3));
      }
    }
    for (const sessionID of ["s1", "s2", "s3"] as const) {
      options.push(choice({ op: "reset", sessionID }, 2));
    }
    for (const sessionID of ["s1", "s2"] as const) {
      options.push(choice({ op: "interrupt", sessionID }, 1));
    }
    for (const sessionID of ["s1", "s2", "s3"] as const) {
      if (snap.liveBySession[sessionID] > 0) {
        options.push(choice({ op: "crashProc", sessionID }, 1));
      }
    }
    options.push(choice({ op: "forkSession", parentID: "s1", childID: "s3" }, 3));
    options.push(choice({ op: "renameSession", sessionID: "s1", title: "Locked User Title" }, 2));
    options.push(choice({ op: "stageRevert", sessionID: "s1" }, 2));
    options.push(choice({ op: "commitRevert", sessionID: "s1" }, 2));
    options.push(choice({ op: "deleteSession", sessionID: "s1" }, 1));
    options.push(choice({ op: "sendSubagentBatch", sessionID: "s1", childID: "child-1" }, 2));
    options.push(choice({ op: "sendSubagentBatch", sessionID: "s1", childID: "child-2" }, 2));
    if (!snap.disposed) options.push(choice({ op: "dispose" }, 1));
    return options;
  },
  async act(w, action) {
    w.hosts.bridge.send(action);
  },
  check(w) {
    const snap = w.snapshots.bridge;
    assert(
      snap.maxConcurrentProcsPerSession <= 1,
      "at-most-one-proc-per-session",
      `saw ${snap.maxConcurrentProcsPerSession} concurrent ACP process(es) for session ${snap.duplicateSpawnSession ?? "?"} (live now: s1=${snap.liveBySession.s1}, s2=${snap.liveBySession.s2}, s3=${snap.liveBySession.s3})`,
    );
    assert(
      snap.maxConcurrentForks <= 1,
      "serialized-fork-per-child",
      `saw ${snap.maxConcurrentForks} concurrent forkSession calls for child session`,
    );
    assert(
      !snap.doubleResetOnRevert,
      "single-reset-on-staged-revert-commit",
      "handleRevertCommitted triggered a second resetSession after staged revert was already reset on prompt",
    );
    assert(
      !snap.lockedTitleLost,
      "locked-title-preserved-across-revert-and-reset",
      "user-renamed locked title was lost before deleteSession",
    );
    assert(
      !snap.titleNotClearedOnDelete,
      "locked-title-cleared-on-delete-session",
      "deleteSession did not clear the stored user-renamed title",
    );
    assert(
      !snap.hasDuplicateBatchBuffer,
      "subagent-batch-waiting-dedups-buffered-results",
      "duplicate background subagent result blocks accumulated in bufferedBackgroundResults",
    );
    assert(
      !snap.disposed || snap.liveCount === 0,
      "no-live-procs-after-dispose",
      `${snap.liveCount} ACP process(es) still live after disposeAll (s1=${snap.liveBySession.s1}, s2=${snap.liveBySession.s2}, s3=${snap.liveBySession.s3})`,
    );
  },
});

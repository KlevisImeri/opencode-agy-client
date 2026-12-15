import { describe, expect, test } from "bun:test";
import { SubagentBroker, type SubagentCapability } from "../src/subagent-broker.js";

type BrokerContext = ConstructorParameters<typeof SubagentBroker>[0];

interface ChildState {
  readonly id: string;
  readonly parentID: string;
  agent: string;
  model: { readonly providerID: string; readonly id: string };
  readonly location: { readonly directory: string };
  readonly metadata: Record<string, unknown>;
  readonly permissions: readonly unknown[];
  inFlightPrompts: number;
  readonly messages: any[];
  readonly waiters: (() => void)[];
  outcome?: "succeeded" | "failed" | "interrupted";
}

interface ToolOutcome {
  readonly ok: boolean;
  readonly childSessionID: string | null;
  readonly errorCode: string | null;
}

type HookSlot = "evaluate" | "context" | "beforeTool";

interface BrokerHarness {
  broker: SubagentBroker;
  cap: SubagentCapability;
  readonly store: Map<string, unknown>;
  readonly sessions: Map<string, any>;
  readonly removedChildIDs: Set<string>;
  readonly seededResumeChildIDs: Set<string>;
  readonly promptedSeededChildIDs: Set<string>;
  driftedChildPrompted: boolean;
  nextChildId: number;
  nextRpcId: number;
  childPromptGate?: Promise<void>;
  readonly hookRefs: Partial<Record<HookSlot, (event: any) => any>>;
  activeHooks: number;
}

function yieldTick(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function flushWaiters(child: ChildState): void {
  for (const resolve of child.waiters.splice(0)) resolve();
}

function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null && typeof (error as any).code === "string") {
    return (error as any).code;
  }
  return error instanceof Error ? error.message : String(error);
}

async function callTool(harness: BrokerHarness, name: "run" | "cancel", args: Record<string, unknown>): Promise<ToolOutcome> {
  try {
    const result = (await (harness.broker as any).handleMcpRpc(
      harness.cap,
      { jsonrpc: "2.0", id: ++harness.nextRpcId, method: "tools/call", params: { name, arguments: args } },
      new AbortController().signal,
    )) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    const text = Array.isArray(result?.content)
      ? result.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n")
      : "";
    if (result?.isError) {
      let code = "MCP_ERROR";
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed?.error?.code === "string") code = parsed.error.code;
      } catch {}
      return { ok: false, childSessionID: null, errorCode: code };
    }
    const match = /\[subagent session: ([^ |\]]+)/.exec(text);
    return { ok: true, childSessionID: match ? match[1] : null, errorCode: null };
  } catch (error) {
    return { ok: false, childSessionID: null, errorCode: errorCodeOf(error) };
  }
}

function makeBrokerContext(harness: BrokerHarness): BrokerContext {
  harness.sessions.set("p1", {
    id: "p1",
    agent: "build",
    model: { providerID: "agy-client", id: "gemini-4-neon" },
    location: { directory: process.cwd() },
    permissions: [],
  });

  const registerHook = (slot: HookSlot, cb?: (event: any) => any) => {
    harness.activeHooks += 1;
    let active = true;
    if (typeof cb === "function") harness.hookRefs[slot] = cb;
    return {
      dispose() {
        if (active) {
          active = false;
          harness.activeHooks -= 1;
          if (harness.hookRefs[slot] === cb) delete harness.hookRefs[slot];
        }
      },
    };
  };

  const runChildPrompt = async (sessionID: string): Promise<void> => {
    const child = harness.sessions.get(sessionID) as ChildState | undefined;
    if (!child) throw new Error(`session ${sessionID} not found`);
    if (harness.seededResumeChildIDs.has(sessionID)) harness.promptedSeededChildIDs.add(sessionID);
    if (child.model.providerID === "agy-client") {
      harness.driftedChildPrompted = true;
    }
    child.inFlightPrompts += 1;
    if (harness.childPromptGate) await harness.childPromptGate;
    await yieldTick();
    await yieldTick();
    if (child.outcome !== "interrupted") {
      child.messages.push({ type: "assistant", finish: "stop", content: [{ type: "text", text: "ok" }] });
    }
    child.inFlightPrompts -= 1;
    flushWaiters(child);
  };

  return {
    storage: {
      async get(key: string): Promise<unknown> {
        await yieldTick();
        return harness.store.get(key);
      },
      async set(key: string, value: unknown): Promise<void> {
        harness.store.set(key, value);
      },
      async remove(key: string): Promise<void> {
        harness.store.delete(key);
      },
    },
    session: {
      async get({ sessionID }: { readonly sessionID: string }): Promise<any> {
        await yieldTick();
        return harness.sessions.get(sessionID);
      },
      async create(input: any): Promise<any> {
        await yieldTick();
        const id = `c${++harness.nextChildId}`;
        const child: ChildState = {
          id,
          parentID: input.parentID,
          agent: input.agent,
          model: input.model,
          location: { directory: process.cwd() },
          metadata: input.metadata ?? {},
          permissions: Array.isArray(input.permissions) ? input.permissions : [],
          inFlightPrompts: 0,
          messages: [],
          waiters: [],
        };
        harness.sessions.set(id, child);
        return {
          id: child.id,
          parentID: child.parentID,
          agent: child.agent,
          model: child.model,
          location: child.location,
          metadata: child.metadata,
          permissions: child.permissions,
        };
      },
      async prompt({ sessionID }: { readonly sessionID: string }): Promise<void> {
        await runChildPrompt(sessionID);
      },
      async synthetic({ sessionID }: { readonly sessionID: string }): Promise<void> {
        await runChildPrompt(sessionID);
      },
      async wait({ sessionID }: { readonly sessionID: string }): Promise<void> {
        const child = harness.sessions.get(sessionID) as ChildState | undefined;
        if (child && child.inFlightPrompts > 0) {
          await new Promise<void>((resolve) => child.waiters.push(resolve));
          return;
        }
        await yieldTick();
      },
      async context({ sessionID }: { readonly sessionID: string }): Promise<any[]> {
        await yieldTick();
        const child = harness.sessions.get(sessionID) as ChildState | undefined;
        return child ? [...child.messages] : [];
      },
      async interrupt({ sessionID }: { readonly sessionID: string }): Promise<void> {
        const child = harness.sessions.get(sessionID) as ChildState | undefined;
        if (child) {
          child.outcome = "interrupted";
          flushWaiters(child);
        }
        await yieldTick();
      },
      async remove({ sessionID }: { readonly sessionID: string }): Promise<void> {
        harness.removedChildIDs.add(sessionID);
        const child = harness.sessions.get(sessionID) as ChildState | undefined;
        harness.sessions.delete(sessionID);
        if (child) flushWaiters(child);
        await yieldTick();
      },
      hook: async (_name?: string, cb?: (event: any) => any) => registerHook("context", cb),
    },
    permission: {
      async assert(): Promise<void> {
        await yieldTick();
      },
      async list(): Promise<any[]> {
        await yieldTick();
        return [];
      },
      async reply(): Promise<void> {
        await yieldTick();
      },
      hook: async (_name?: string, cb?: (event: any) => any) => registerHook("evaluate", cb),
    },
    tool: {
      hook: async (_name?: string, cb?: (event: any) => any) => registerHook("beforeTool", cb),
    },
    agent: {
      async list(): Promise<{ data: any[] }> {
        await yieldTick();
        return {
          data: [
            {
              id: "explore",
              mode: "subagent",
              model: { providerID: "openai", id: "gpt-5.4" },
              permissions: [{ action: "edit", resource: "*", effect: "deny" }],
            },
            { id: "general", mode: "subagent", permissions: [] },
            { id: "build", mode: "primary", permissions: [] },
          ],
        };
      },
    },
    model: {
      async list(): Promise<{ data: any[] }> {
        await yieldTick();
        return { data: [{ providerID: "openai", id: "gpt-5.4", type: "chat" }] };
      },
      async default(): Promise<{ data: any }> {
        await yieldTick();
        return { data: { providerID: "openai", id: "gpt-5.4" } };
      },
    },
  } as unknown as BrokerContext;
}

function createHarness(): BrokerHarness {
  const harness: BrokerHarness = {
    broker: undefined as unknown as SubagentBroker,
    cap: undefined as unknown as SubagentCapability,
    store: new Map(),
    sessions: new Map(),
    removedChildIDs: new Set(),
    seededResumeChildIDs: new Set(),
    promptedSeededChildIDs: new Set(),
    driftedChildPrompted: false,
    nextChildId: 0,
    nextRpcId: 0,
    hookRefs: {},
    activeHooks: 0,
  };
  harness.broker = new SubagentBroker(makeBrokerContext(harness), process.cwd());
  return harness;
}

async function activeChildID(harness: BrokerHarness): Promise<string> {
  const deadline = Date.now() + 2000;
  while ((harness.broker as any).childRuns.size === 0 && Date.now() < deadline) await yieldTick();
  const childID = [...((harness.broker as any).childRuns.keys() as Iterable<string>)][0];
  expect(typeof childID).toBe("string");
  expect(childID.length).toBeGreaterThan(0);
  return childID;
}

async function runParentEventCase(kind: "forked" | "failed" | "deleted" | "archived" | "moved"): Promise<void> {
  const harness = createHarness();
  let releaseGate = () => {};
  let activeRun: Promise<ToolOutcome> | undefined;
  try {
    await harness.broker.start();
    harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
    harness.childPromptGate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    activeRun = callTool(harness, "run", { description: `parent event ${kind}`, prompt: "do work", agent: "explore" });
    const childID = await activeChildID(harness);
    const forkID = `forked-${kind}`;
    const event =
      kind === "forked"
        ? { type: "session.forked", data: { sessionID: forkID, parentID: childID } }
        : kind === "failed"
          ? { type: "session.execution.failed", data: { sessionID: "p1" } }
          : { type: `session.${kind}`, data: { sessionID: "p1" } };
    const eventP = harness.broker.handleEvent(event);
    releaseGate();
    harness.childPromptGate = undefined;
    const [outcome] = await Promise.all([activeRun, eventP]);
    const expectedCode = kind === "forked" ? "CHILD_FORKED" : kind === "failed" ? "PARENT_FAILED" : "REVOKED";
    expect(outcome.errorCode).toBe(expectedCode);
    if (kind === "forked") {
      expect(harness.removedChildIDs.has(forkID)).toBe(true);
    }
    if (kind === "failed") {
      expect((harness.broker as any).mcpServer.capabilities.has("p1")).toBe(true);
    } else if (kind === "deleted" || kind === "archived" || kind === "moved") {
      expect((harness.broker as any).mcpServer.capabilities.has("p1")).toBe(false);
    }
  } finally {
    releaseGate();
    harness.childPromptGate = undefined;
    await (activeRun ?? Promise.resolve()).catch(() => undefined);
    await harness.broker.dispose();
    expect(harness.activeHooks).toBe(0);
  }
}

describe("SubagentBroker node tests", () => {
  test("cancels an active child run with AGENT_DRIFT on session.agent.selected drift", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "drift event task", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const child = harness.sessions.get(childID) as ChildState | undefined;
      expect(child).toBeDefined();
      child!.agent = "general";
      const eventP = harness.broker.handleEvent({
        type: "session.agent.selected",
        data: { sessionID: childID, agent: "general" },
      });
      releaseGate();
      harness.childPromptGate = undefined;
      const [outcome] = await Promise.all([activeRun, eventP]);
      expect(outcome.errorCode).toBe("AGENT_DRIFT");
      expect(harness.sessions.get(childID)?.outcome).toBe("interrupted");
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("registered hook callbacks enforce child restrictions and workspace rules", async () => {
    const harness = createHarness();
    let releaseGate = () => {};
    let activeRun: Promise<ToolOutcome> | undefined;
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      harness.childPromptGate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      activeRun = callTool(harness, "run", { description: "hook probe task", prompt: "do work", agent: "explore" });
      const childID = await activeChildID(harness);
      const evaluate = harness.hookRefs.evaluate;
      const prepareContext = harness.hookRefs.context;
      const beforeTool = harness.hookRefs.beforeTool;
      expect(typeof evaluate).toBe("function");
      expect(typeof prepareContext).toBe("function");
      expect(typeof beforeTool).toBe("function");

      const childSubagentEvent: any = { sessionID: childID, action: "opencode_agy_client.subagent", effect: undefined };
      evaluate!(childSubagentEvent);
      expect(childSubagentEvent.effect).toBe("deny");
      expect(String(childSubagentEvent.message ?? "")).toMatch(/cannot start another subagent/);

      const readonlyEditEvent: any = { sessionID: childID, action: "edit", resources: ["src/index.ts"], effect: undefined };
      evaluate!(readonlyEditEvent);
      expect(readonlyEditEvent.effect).toBe("deny");
      expect(String(readonlyEditEvent.message ?? "")).toMatch(/read-only OpenCode subagent/);

      const sensitiveShellEvent: any = { sessionID: childID, action: "shell", resources: ["cat .env"], metadata: { path: ".env" }, effect: undefined };
      evaluate!(sensitiveShellEvent);
      expect(sensitiveShellEvent.effect).toBe("deny");
      expect(String(sensitiveShellEvent.message ?? "")).toMatch(/credential or secret paths/);

      const allowedReadEvent: any = { sessionID: childID, action: "read", resources: ["README.md"], effect: undefined };
      evaluate!(allowedReadEvent);
      expect(allowedReadEvent.effect).toBe("allow");

      const parentSubagentEvent: any = {
        sessionID: "p1",
        action: "opencode_agy_client.subagent",
        metadata: { description: "probe" },
        effect: undefined,
      };
      evaluate!(parentSubagentEvent);
      expect(parentSubagentEvent.effect).toBe("ask");
      expect(String(parentSubagentEvent.message ?? "")).toMatch(/Approve one OpenCode subagent/);
      expect(String(parentSubagentEvent.message ?? "")).toContain("probe");

      const contextEvent: any = {
        sessionID: childID,
        tools: {
          read: {},
          edit: {},
          write: {},
          shell: {},
          glob: {},
          "mcp_opencode-subagent_run": {},
          "mcp_opencode-worktree_worktree_create": {},
        },
      };
      prepareContext!(contextEvent);
      expect(Object.keys(contextEvent.tools).sort()).toEqual(["glob", "read", "shell"]);

      expect(() => beforeTool!({ sessionID: childID, tool: "edit", args: {} })).toThrow(
        /disabled for read-only OpenCode subagent sessions/,
      );
      expect(() =>
        beforeTool!({ sessionID: childID, tool: "mcp_custom", info: { options: { namespace: "opencode-subagent" } } }),
      ).toThrow(/disabled for OpenCode subagent sessions/);
      expect(() => beforeTool!({ sessionID: childID, tool: "shell", args: { command: "agy status" } })).toThrow(/cannot invoke agy/);
      expect(() => beforeTool!({ sessionID: childID, tool: "shell", args: { command: "cat .env" } })).toThrow(
        /credential or secret paths/,
      );
      expect(() => beforeTool!({ sessionID: childID, tool: "read", args: { path: ".env" } })).toThrow(
        /credential or secret paths/,
      );
      expect(() => beforeTool!({ sessionID: childID, tool: "read", args: { path: "README.md" } })).not.toThrow();
      expect(() => beforeTool!({ sessionID: "p1", tool: "edit", args: { path: ".env" } })).not.toThrow();

      releaseGate();
      harness.childPromptGate = undefined;
      const outcome = await activeRun;
      expect(outcome.ok).toBe(true);
    } finally {
      releaseGate();
      harness.childPromptGate = undefined;
      await (activeRun ?? Promise.resolve()).catch(() => undefined);
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });

  test("parent lifecycle events cancel or revoke active child runs cleanly", async () => {
    for (const kind of ["forked", "failed", "deleted", "archived", "moved"] as const) {
      await runParentEventCase(kind);
    }
  });

  test("restoreInterruptedRuns resumes a persisted compatible child run", async () => {
    const harness = createHarness();
    try {
      await harness.broker.start();
      harness.cap = await harness.broker.issueCapability("p1", process.cwd(), "build");
      const childSessionID = "resume-positive";
      harness.sessions.set(childSessionID, {
        id: childSessionID,
        parentID: "p1",
        agent: "explore",
        model: { providerID: "openai", id: "gpt-5.4" },
        location: { directory: process.cwd() },
        metadata: {
          opencodeAgyClientSubagent: { parentSessionID: "p1", agent: "explore", runID: "resume-positive-run" },
        },
        permissions: [],
        messages: [],
        waiters: [],
        inFlightPrompts: 0,
      });
      harness.seededResumeChildIDs.add(childSessionID);
      const storageKey = (harness.broker as any).interruptedRunsStorageKey() as string;
      harness.store.set(storageKey, {
        savedAt: Date.now(),
        runs: [
          {
            runID: "resume-positive-run",
            parentSessionID: "p1",
            childSessionID,
            parentCwd: process.cwd(),
            description: "resumed task",
            agent: "explore",
            model: { providerID: "openai", id: "gpt-5.4" },
            readOnly: true,
          },
        ],
      });
      await harness.broker.restoreInterruptedRuns();
      await yieldTick();
      await yieldTick();
      const deadline = Date.now() + 2000;
      while (harness.broker.hasActiveRuns("p1") && Date.now() < deadline) await yieldTick();
      expect(harness.promptedSeededChildIDs.has(childSessionID)).toBe(true);
      expect(harness.driftedChildPrompted).toBe(false);
      expect(harness.store.has(storageKey)).toBe(false);
      const child = harness.sessions.get(childSessionID) as ChildState | undefined;
      expect(child).toBeDefined();
      expect(Array.isArray(child!.messages)).toBe(true);
      expect(child!.messages.some((message: any) => message?.type === "assistant")).toBe(true);
    } finally {
      await harness.broker.dispose();
      expect(harness.activeHooks).toBe(0);
    }
  });
});

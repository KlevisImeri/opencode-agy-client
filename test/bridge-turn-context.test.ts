import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACP_PROVIDER_ID } from "../src/prompt-guard.js";
import {
  ACP_TURN_CONTEXT_KEYS,
  AgySessionBridge,
  isPromptTextAlreadyContained,
  readAcpTurnContext,
  resolveAgentSystem,
  writeAcpTurnContext,
  type AcpTurnContext,
  type AgentSystemApi,
} from "../src/session-bridge.js";

interface TestStorage {
  readonly data: Map<string, unknown>;
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

function createStorage(): TestStorage {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
  };
}

function withTempDir<T>(prefix: string, fn: (directory: string) => Promise<T>): Promise<T> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fn(directory).finally(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });
}

function writeSkill(directory: string, id: string): void {
  const skillDirectory = path.join(directory, ".opencode", "skills", id);
  fs.mkdirSync(skillDirectory, { recursive: true });
  fs.writeFileSync(path.join(skillDirectory, "SKILL.md"), `---\nname: ${id}\ndescription: ${id} description\n---\n\n# ${id}\n`);
}

/** Builds the `ctx.skill.list()` catalog OpenCode serves for the skills written under `.opencode/skills`. */
function listSkillCatalog(directory: string) {
  const root = path.join(directory, ".opencode", "skills");
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).map((id) => {
    const skillPath = path.join(root, id, "SKILL.md");
    return {
      id,
      name: id,
      description: `${id} description`,
      path: skillPath,
      content: fs.readFileSync(skillPath, "utf8"),
    };
  });
}

interface HarnessOptions {
  readonly agent?: AgentSystemApi;
  readonly beforeNewSession?: () => Promise<void>;
}

interface PromptCall {
  readonly sessionId: string;
  readonly blocks: ReadonlyArray<any>;
}

const createBridgeHarness = (directory: string, options: HarnessOptions = {}) => {
  const storage = createStorage();
  const promptCalls: PromptCall[] = [];
  let nextSessionNum = 0;

  const createProc = (procOptions: any): any => {
    const handlers = { onUpdate: procOptions?.onUpdate, onExit: procOptions?.onExit };
    let cancelCallback: (() => void) | undefined;
    const currentModelId = "gemini-4-neon";
    return {
      isClosed: false,
      agentVersion: "1.6.0",
      supportsEmbeddedContext: () => true,
      supportsImage: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      supportsCloseSession: () => true,
      initialize: async () => ({ agentInfo: { version: "1.6.0" } }),
      authenticateIfConfigured: async () => false,
      withAuthRetry: async <T,>(fn: () => Promise<T>) => await fn(),
      newSession: async () => {
        await options.beforeNewSession?.();
        return { sessionId: `acp-${++nextSessionNum}`, models: { currentModelId } };
      },
      resumeSession: async (sessionId: string) => ({ sessionId, models: { currentModelId } }),
      forkSession: async () => ({ sessionId: `acp-fork-${++nextSessionNum}`, models: { currentModelId } }),
      setConfigOption: async () => ({ configOptions: [] }),
      setModel: async () => ({}),
      prompt: async (sessionId: string, blocks: ReadonlyArray<any>) => {
        promptCalls.push({ sessionId, blocks });
        handlers.onUpdate?.(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Completed" },
        });
        return { stopReason: "end_turn" };
      },
      notifyCancel: () => cancelCallback?.(),
      closeSession: async () => {},
      rebindHandlers: (next: any) => Object.assign(handlers, next),
      setMcpServers: () => {},
      dispose: async () => {
        cancelCallback = undefined;
      },
      onCancel: (fn: () => void) => {
        cancelCallback = fn;
      },
    };
  };

  const bridge = new AgySessionBridge(
    {
      location: { directory, project: { id: "proj_turn_context" } },
      storage,
      permission: { assert: async () => {} },
      provider: { reload: async () => {} },
      session: {
        get: async ({ sessionID }: any) => ({ id: sessionID, location: { directory } }),
        context: async () => [],
      },
      skill: {
        list: async () => ({ location: { directory }, data: listSkillCatalog(directory) }),
      },
      ...(options.agent ? { agent: options.agent } : {}),
    } as any,
    directory,
    {
      codeMode: { enabled: false },
      skills: false,
      worktrees: false,
      disableHandover: true,
      createProc,
    } as any,
  );

  // Enable only the instruction-block half of the skill bridge so the test never starts its HTTP server.
  (bridge as any).skillsEnabled = true;
  (bridge as any).skillBridgeHost = {
    isEnabled: true,
    revokeSession: async () => {},
    buildMcpServer: async () => undefined,
    dispose: async () => {},
  };

  return { bridge, storage, promptCalls };
};

const drainStream = async (stream: ReadableStream<any>): Promise<any[]> => {
  const chunks: any[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
};

const promptText = (calls: ReadonlyArray<PromptCall>): string =>
  calls
    .flatMap((call) => call.blocks)
    .map((block) => (typeof block?.text === "string" ? block.text : ""))
    .join("\n");

const primaryHeaders = (sessionID: string, agent: string) => ({
  "x-opencode-session-id": sessionID,
  "x-opencode-request-kind": "primary",
  "x-opencode-agent": agent,
});

const userPrompt = [{ role: "user", content: [{ type: "text", text: "Run the turn context test" }] }];

describe("providerOptions turn context", () => {
  test("doStream prefers per-turn providerOptions over concurrent stored session changes", async () => {
    await withTempDir("agy-turn-context-per-turn-", async (directory) => {
      let releaseNewSession: () => void = () => {};
      let markNewSessionStarted: () => void = () => {};
      const newSessionStarted = new Promise<void>((resolve) => {
        markNewSessionStarted = resolve;
      });
      const newSessionGate = new Promise<void>((resolve) => {
        releaseNewSession = resolve;
      });

      const harness = createBridgeHarness(directory, {
        beforeNewSession: async () => {
          markNewSessionStarted();
          await newSessionGate;
        },
      });
      const { bridge, promptCalls } = harness;
      const sessionID = "ses_turn_context_override";
      writeSkill(directory, "per-turn-skill");
      writeSkill(directory, "stale-skill");
      writeSkill(directory, "raced-skill");
      bridge.setSessionAgent(sessionID, "stale-agent");
      bridge.setSessionInstructions(sessionID, "STALE STORED INSTRUCTIONS");
      bridge.setSessionDate(sessionID, "stale-stored-date");
      (bridge as any).getOrCreateSession(sessionID).lastOpenCodeDate = "previous-day";

      const providerOptions = {
        [ACP_PROVIDER_ID]: {
          [ACP_TURN_CONTEXT_KEYS.agent]: "per-turn-agent",
          [ACP_TURN_CONTEXT_KEYS.agentSystem]: "PER-TURN AGENT SYSTEM",
          [ACP_TURN_CONTEXT_KEYS.instructions]: "PER-TURN INSTRUCTIONS",
          [ACP_TURN_CONTEXT_KEYS.skills]: [{ id: "per-turn-skill", description: "per-turn skill" }],
          [ACP_TURN_CONTEXT_KEYS.date]: "per-turn-date",
        },
      };

      try {
        const model = bridge.createLanguageModel("gemini-4-neon");
        const pending = model.doStream({
          prompt: userPrompt,
          headers: primaryHeaders(sessionID, "per-turn-agent"),
          providerOptions,
        } as any);

        await newSessionStarted;
        // A concurrent context hook for another turn rewrites the stored values while this request waits.
        bridge.setSessionAgent(sessionID, "raced-agent");
        bridge.setSessionInstructions(sessionID, "RACED INSTRUCTIONS");
        bridge.setSessionSkills(sessionID, [{ id: "raced-skill", description: "raced skill" }]);
        bridge.setSessionDate(sessionID, "raced-date");
        releaseNewSession();

        const { stream } = await pending;
        await drainStream(stream);

        const text = promptText(promptCalls);
        expect(text).toContain("PER-TURN AGENT SYSTEM");
        expect(text).toContain("PER-TURN INSTRUCTIONS");
        expect(text).toContain("per-turn-skill");
        expect(text).not.toContain("RACED INSTRUCTIONS");
        expect(text).not.toContain("STALE STORED INSTRUCTIONS");
        expect(text).not.toContain("raced-skill");
        expect(text).not.toContain("stale-stored-date");
        expect(text).not.toContain("[Active OpenCode agent: raced-agent]");

        // The session is live now, so a date change emits the per-turn rollover notice.
        bridge.setSessionDate(sessionID, "raced-date");
        (bridge as any).getOrCreateSession(sessionID).lastOpenCodeDate = "previous-day";
        const secondPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "Completed" }] },
          ...userPrompt,
        ];
        const second = await model.doStream({
          prompt: secondPrompt,
          headers: primaryHeaders(sessionID, "per-turn-agent"),
          providerOptions: { [ACP_PROVIDER_ID]: { date: "per-turn-date-2" } },
        } as any);
        await drainStream(second.stream);
        const secondText = promptText(promptCalls.slice(1));
        expect(secondText).toContain("[Current date updated: per-turn-date-2]");
        expect(secondText).not.toContain("raced-date");
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("doStream falls back to stored session values when providerOptions are omitted", async () => {
    await withTempDir("agy-turn-context-fallback-", async (directory) => {
      const harness = createBridgeHarness(directory, {
        agent: {
          get: async () => ({ data: { mode: "primary", system: "FALLBACK AGENT SYSTEM" } }),
        },
      });
      const { bridge, promptCalls } = harness;
      const sessionID = "ses_turn_context_fallback";
      writeSkill(directory, "fallback-skill");
      bridge.setSessionAgent(sessionID, "fallback-agent");
      bridge.setSessionInstructions(sessionID, "FALLBACK INSTRUCTIONS");
      bridge.setSessionSkills(sessionID, [{ id: "fallback-skill", description: "fallback skill" }]);
      bridge.setSessionDate(sessionID, "fallback-date");
      (bridge as any).getOrCreateSession(sessionID).lastOpenCodeDate = "previous-day";

      try {
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: userPrompt,
          headers: primaryHeaders(sessionID, "fallback-agent"),
        } as any);
        await drainStream(stream);

        const text = promptText(promptCalls);
        expect(text).toContain("FALLBACK AGENT SYSTEM");
        expect(text).toContain("FALLBACK INSTRUCTIONS");
        expect(text).toContain("fallback-skill");

        // The session is live now, so a date change emits the stored fallback rollover notice.
        bridge.setSessionDate(sessionID, "fallback-date");
        (bridge as any).getOrCreateSession(sessionID).lastOpenCodeDate = "previous-day";
        const secondPrompt = [
          ...userPrompt,
          { role: "assistant", content: [{ type: "text", text: "Completed" }] },
          ...userPrompt,
        ];
        const second = await model.doStream({
          prompt: secondPrompt,
          headers: primaryHeaders(sessionID, "fallback-agent"),
        } as any);
        await drainStream(second.stream);
        expect(promptText(promptCalls.slice(1))).toContain("[Current date updated: fallback-date]");
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("doStream skips the agent block when the agent system prompt is already in instructions", async () => {
    await withTempDir("agy-turn-context-dedupe-", async (directory) => {
      const harness = createBridgeHarness(directory, {
        agent: {
          get: async () => ({ data: { mode: "primary", system: "SHARED AGENT SYSTEM" } }),
        },
      });
      const { bridge, promptCalls } = harness;
      const sessionID = "ses_turn_context_dedupe";

      try {
        const model = bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: userPrompt,
          headers: primaryHeaders(sessionID, "build"),
          providerOptions: {
            [ACP_PROVIDER_ID]: {
              agent: "build",
              agentSystem: "SHARED AGENT SYSTEM",
              instructions: "BASE INSTRUCTIONS\n\nSHARED AGENT SYSTEM",
            },
          },
        } as any);
        await drainStream(stream);

        const text = promptText(promptCalls);
        expect(text).toContain("BASE INSTRUCTIONS");
        expect(text).toContain("SHARED AGENT SYSTEM");
        expect(text).not.toContain("[Active OpenCode agent:");
      } finally {
        await bridge.disposeAll({ allowHandover: false });
      }
    });
  });

  test("doStream still streams when ctx.agent.get fails or is absent", async () => {
    await withTempDir("agy-turn-context-agentless-", async (directory) => {
      const failing = createBridgeHarness(directory, {
        agent: {
          get: async () => {
            throw new Error("agent store offline");
          },
        },
      });
      const sessionID = "ses_turn_context_agentless";
      try {
        const model = failing.bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: userPrompt,
          headers: primaryHeaders(sessionID, "build"),
        } as any);
        const chunks = await drainStream(stream);
        expect(chunks.some((chunk) => chunk.type === "finish")).toBe(true);
        const text = promptText(failing.promptCalls);
        expect(text).toContain("Run the turn context test");
        expect(text).not.toContain("[Active OpenCode agent:");
      } finally {
        await failing.bridge.disposeAll({ allowHandover: false });
      }
    });

    await withTempDir("agy-turn-context-agentless-absent-", async (directory) => {
      const absent = createBridgeHarness(directory);
      const sessionID = "ses_turn_context_agentless_absent";
      try {
        const model = absent.bridge.createLanguageModel("gemini-4-neon");
        const { stream } = await model.doStream({
          prompt: userPrompt,
          headers: primaryHeaders(sessionID, "build"),
        } as any);
        const chunks = await drainStream(stream);
        expect(chunks.some((chunk) => chunk.type === "finish")).toBe(true);
      } finally {
        await absent.bridge.disposeAll({ allowHandover: false });
      }
    });
  });
});

describe("turn context option helpers", () => {
  test("writeAcpTurnContext stores trimmed values under the provider option keys", () => {
    const options: Record<string, unknown> = {};
    const context: AcpTurnContext = {
      agent: "  build  ",
      agentSystem: "  Agent system  ",
      instructions: "  Instructions  ",
      skills: [{ id: " skill-a ", description: "  A skill  " }],
      date: "  Sunday  ",
    };

    writeAcpTurnContext(options, context);

    expect(options).toEqual({
      agent: "build",
      agentSystem: "Agent system",
      instructions: "Instructions",
      skills: [{ id: "skill-a", description: "A skill" }],
      date: "Sunday",
    });
  });

  test("readAcpTurnContext reads only the ACP provider bag and ignores malformed values", () => {
    expect(
      readAcpTurnContext({
        other: { agent: "wrong-provider" },
        [ACP_PROVIDER_ID]: {
          agent: "build",
          agentSystem: 42,
          instructions: "Instructions",
          skills: [{ id: "skill-a", description: "A" }, { id: 7, description: "bad" }, { id: "skill-a", description: "dup" }],
          date: "Sunday",
        },
      }),
    ).toEqual({
      agent: "build",
      instructions: "Instructions",
      skills: [{ id: "skill-a", description: "A" }],
      date: "Sunday",
    });
    expect(readAcpTurnContext(undefined)).toEqual({});
    expect(readAcpTurnContext({ [ACP_PROVIDER_ID]: "not-an-object" })).toEqual({});
  });

  test("isPromptTextAlreadyContained ignores whitespace differences and empty text", () => {
    expect(isPromptTextAlreadyContained("Agent   role", "Intro\n\nAgent role\n\nEnd")).toBe(true);
    expect(isPromptTextAlreadyContained("Missing role", "Agent role")).toBe(false);
    expect(isPromptTextAlreadyContained("   ", "Agent role")).toBe(false);
    expect(isPromptTextAlreadyContained(undefined, "Agent role")).toBe(false);
  });

  test("resolveAgentSystem unwraps data, trims, caps, and reports no prompt for rejected agents", async () => {
    const seen: Array<{ agentID: string; location?: { directory: string } }> = [];
    const api: AgentSystemApi = {
      get: async (input) => {
        seen.push(input);
        if (input.agentID === "wrapped") return { data: { mode: "primary", system: "  Custom agent system  " } };
        if (input.agentID === "raw") return { mode: "subagent", system: " Raw agent system " };
        if (input.agentID === "no-mode") return { data: { system: "Ignored" } };
        if (input.agentID === "no-system") return { data: { mode: "primary" } };
        if (input.agentID === "blank") return { data: { mode: "primary", system: "   " } };
        if (input.agentID === "huge") return { data: { mode: "primary", system: "x".repeat(20_000) } };
        throw new Error("lookup failed");
      },
    };

    expect(await resolveAgentSystem(api, "wrapped", "/workspace")).toBe("Custom agent system");
    expect(await resolveAgentSystem(api, "raw")).toBe("Raw agent system");
    expect(await resolveAgentSystem(api, "no-mode")).toBeUndefined();
    expect(await resolveAgentSystem(api, "no-system")).toBeUndefined();
    expect(await resolveAgentSystem(api, "blank")).toBeUndefined();
    expect(await resolveAgentSystem(api, "huge")).toHaveLength(16_000);
    expect(await resolveAgentSystem(api, "explodes")).toBeUndefined();
    expect(await resolveAgentSystem(undefined, "wrapped")).toBeUndefined();
    expect(await resolveAgentSystem({}, "wrapped")).toBeUndefined();
    expect(seen[0]).toEqual({ agentID: "wrapped", location: { directory: "/workspace" } });
  });
});

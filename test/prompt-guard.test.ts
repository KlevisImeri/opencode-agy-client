import { describe, expect, test } from "bun:test";
import { APICallError } from "@ai-sdk/provider";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { createNdjsonLineParser } from "../src/mcp-http.js";
import {
  buildHistoryCheckpointWindow,
  buildPlainTextHandoffBlock,
  canonicalJson,
  capHistoryWindowAtToolBoundary,
  capSubagentBackgroundResults,
  classifyQuotaError,
  decideHistorySync,
  extractPriorPromptMessages,
  findSafeSyncBoundary,
  fingerprintPromptGroups,
  formatCooldownDuration,
  isGlobalBreakerError,
  isQuotaFailureError,
  isTosDisabledError,
  parseQuotaRetrySeconds,
  summarizeTitleFromMessages,
} from "../src/prompt-guard.js";
import { isSensitiveRelativePath } from "../src/security.mjs";
import { clearAgyQuotaCache, shouldFallbackToPlainAgyUsage } from "../src/binary.js";
import { deriveSafeShellSavePattern } from "../src/session-permissions.js";
import { serializeCappedToolInput } from "../src/session-tools.js";
import {
  createAcpApiCallError,
  mapAcpStopReason,
  toUpstreamApiCallError,
  type UnifiedFinishReason,
} from "../src/session-errors.js";

const ndjsonFragment = gen.constantFrom(
  "hello",
  "café",
  "cafe\u0301",
  "日本語",
  "🚀",
  "⚠️",
  '{"path":"a/b.json"}',
  "id=42",
);

const ndjsonLine = gen
  .array(ndjsonFragment, { minLength: 1, maxLength: 4 })
  .map((fragments) => fragments.join(" "));

const ndjsonCase = gen
  .tuple(
    gen.array(ndjsonLine, { minLength: 1, maxLength: 6 }),
    gen.constantFrom("\n", "\r\n"),
    gen.constantFrom("whole", "cuts", "bytewise"),
    gen.array(gen.int({ min: 1, max: 300 }), { minLength: 1, maxLength: 8 }),
  )
  .map(([lines, separator, mode, rawCuts]) => ({ lines, separator, mode, rawCuts }));

propTest(
  "createNdjsonLineParser reconstructs lines across arbitrary UTF-8 byte splits",
  property(ndjsonCase, ({ lines, separator, mode, rawCuts }) => {
    const bytes = Buffer.from(`${lines.join(separator)}\n`, "utf8");
    const boundaries =
      mode === "whole"
        ? []
        : mode === "bytewise"
          ? Array.from({ length: bytes.length - 1 }, (_, index) => index + 1)
          : [...new Set(rawCuts.filter((cut) => cut > 0 && cut < bytes.length))].sort((a, b) => a - b);
    const received: string[] = [];
    const parser = createNdjsonLineParser((line) => received.push(line));
    let start = 0;
    for (const end of [...boundaries, bytes.length]) {
      parser.push(bytes.subarray(start, end));
      start = end;
    }
    expect(received).toEqual(lines.map((line) => line.trim()));
  }),
);

const handoffWord = gen.constantFrom(
  "alpha",
  "beta",
  "gamma",
  "note:",
  "value=42",
  "(see",
  "docs)",
  "日本語",
  "🚀",
  "café",
  "line\nbreak",
);

const handoffSecret = gen
  .tuple(
    gen.string({ charset: "alphanumeric", minLength: 8, maxLength: 12 }),
    gen.constantFrom("ghp_", "Bearer ", "password=", "token="),
  )
  .map(([token, prefix]) => ({ token, text: `${prefix}${token}` }));

const handoffPiece = gen.oneOf(
  handoffWord.map((text) => ({ text, secret: undefined as string | undefined })),
  handoffSecret.map(({ token, text }) => ({ text, secret: token })),
);

const handoffMessage = gen
  .tuple(gen.constantFrom("user", "assistant"), gen.array(handoffPiece, { minLength: 1, maxLength: 4 }))
  .map(([role, pieces]) => ({
    role,
    content: [{ type: "text", text: pieces.map((piece) => piece.text).join(" ") }],
    secrets: pieces.flatMap((piece) => (piece.secret === undefined ? [] : [piece.secret])),
  }));

const handoffCase = gen
  .tuple(
    gen.array(handoffMessage, { minLength: 1, maxLength: 6 }),
    gen.constantFrom("delta", "full"),
    gen.constantFrom(0, 120, 260, 500, 1000),
  )
  .map(([messages, mode, maxChars]) => ({ messages, mode, maxChars }));

propTest(
  "buildPlainTextHandoffBlock respects the character budget and scrubs credentials",
  property(handoffCase, ({ messages, mode, maxChars }) => {
    const block = buildPlainTextHandoffBlock(messages, { mode, maxChars }) as { text: string } | undefined;
    expect(block).toBeDefined();
    const text = block!.text;
    const header =
      mode === "delta"
        ? "[Context from external-provider turns since your last Antigravity reply (plain text only)]"
        : "[Conversation handoff from earlier turns in this OpenCode session (plain text only)]";
    const footer = mode === "delta" ? "[End external-provider context]" : "[End conversation handoff]";
    expect(text.length).toBeLessThanOrEqual(Math.max(header.length + footer.length + 32, Math.floor(maxChars)));
    for (const message of messages) {
      for (const secret of message.secrets) expect(text).not.toContain(secret);
    }
  }),
);

const backgroundChar = gen.constantFrom("a", "Z", "0", " ", "\n", "🚀", "é");

const backgroundCase = gen
  .tuple(gen.array(backgroundChar, { minLength: 600, maxLength: 1200 }), gen.constantFrom(200, 300, 500))
  .map(([chars, maxBytes]) => ({ body: chars.join(""), maxBytes }));

propTest(
  "capSubagentBackgroundResults caps subagent bodies and leaves other kinds untouched",
  property(backgroundCase, ({ body, maxBytes }) => {
    const subagent = `<background-result kind="subagent" sessionID="s1">${body}</background-result>`;
    const shell = `<background-result kind="shell">${body}</background-result>`;
    const out = capSubagentBackgroundResults(`before\n${subagent}\nafter ${shell}`, maxBytes);
    const inner = /<background-result\b[^>]*>([\s\S]*?)<\/background-result>/.exec(out)?.[1] ?? "";
    expect(Buffer.byteLength(inner, "utf8")).toBeLessThanOrEqual(maxBytes);
    expect(out).not.toContain("\uFFFD");
    expect(out).toContain(shell);
    expect(capSubagentBackgroundResults(shell, maxBytes)).toBe(shell);
  }),
);

const historyText = gen.constantFrom("alpha", "beta 🚀", "日本語", "café", "42", "line\nbreak");

const historyCase = gen
  .tuple(gen.array(historyText, { minLength: 1, maxLength: 4 }), historyText)
  .map(([texts, appended]) => {
    const prior: any[] = [];
    for (const [index, text] of texts.entries()) {
      prior.push({ role: "user", content: [{ type: "text", text: `user ${index} ${text}` }] });
      prior.push({
        role: "assistant",
        providerMetadata: { "agy-client": { sessionID: `s${index}` } },
        content: [{ type: "text", text: `assistant ${index} reply` }],
      });
    }
    return { prior, appended };
  });

propTest(
  "decideHistorySync continues exact checkpoints, catches up appended turns, and detects edits",
  property(historyCase, ({ prior, appended }) => {
    const saved = fingerprintPromptGroups(prior).map(({ hash, role }) => ({ hash, role }));
    expect(saved.length).toBeGreaterThan(0);
    expect(decideHistorySync(prior, saved)).toEqual({ kind: "continue" });

    const extended = [
      ...prior,
      { role: "user", content: [{ type: "text", text: `follow-up ${appended}` }] },
      { role: "assistant", content: [{ type: "text", text: "external provider reply" }] },
    ];
    const appendedDecision = decideHistorySync(extended, saved);
    expect(appendedDecision.kind).toBe("catch-up");
    if (appendedDecision.kind === "catch-up") {
      expect(appendedDecision.deltaStart).toBeGreaterThanOrEqual(0);
      expect(appendedDecision.deltaStart).toBeLessThan(extended.length);
      expect(appendedDecision.deltaStart).toBe(prior.length);
    }

    const mutated = prior.map((message, index) =>
      index === 0 ? { ...message, content: [{ type: "text", text: `${message.content[0].text} edited` }] } : message,
    );
    expect(decideHistorySync(mutated, saved)).toEqual({ kind: "changed" });
  }),
);

describe("decideHistorySync interrupted turn handling", () => {
  const user1 = { role: "user", content: [{ type: "text", text: "first prompt" }] };
  const partialAssistantNoMarker = { role: "assistant", content: [{ type: "text", text: "partial reply before cancel" }] };
  const secondPartialAssistantNoMarker = { role: "assistant", content: [{ type: "text", text: "second partial chunk" }] };
  const savedAfterUser1 = fingerprintPromptGroups([user1]).map(({ hash, role }) => ({ hash, role }));

  test("continues cleanly over trailing unmarked partial assistant replies when interrupted is true", () => {
    expect(decideHistorySync([user1, partialAssistantNoMarker], savedAfterUser1)).toEqual({
      kind: "catch-up",
      deltaStart: 1,
    });
    expect(
      decideHistorySync([user1, partialAssistantNoMarker], savedAfterUser1, { interrupted: true }),
    ).toEqual({ kind: "continue" });
    expect(
      decideHistorySync(
        [user1, partialAssistantNoMarker, secondPartialAssistantNoMarker],
        savedAfterUser1,
        { interrupted: true },
      ),
    ).toEqual({ kind: "continue" });
  });

  test("returns delta catch-up starting after skipped partial reply when an external model answered later", () => {
    const prior = [
      user1,
      partialAssistantNoMarker,
      { role: "user", content: [{ type: "text", text: "external question" }] },
      { role: "assistant", content: [{ type: "text", text: "external model reply" }] },
    ];
    expect(decideHistorySync(prior, savedAfterUser1, { interrupted: true })).toEqual({
      kind: "catch-up",
      deltaStart: 2,
    });
  });

  test("does not blindly skip interrupted partial assistant messages containing tool-call parts", () => {
    const partialWithToolCall = {
      role: "assistant",
      content: [
        { type: "text", text: "running tool..." },
        { type: "tool-call", toolCallId: "tc_1", toolName: "read", input: { path: "README.md" } },
      ],
    };
    const acpPartialWithMatchedTool = {
      role: "assistant",
      providerMetadata: { "agy-client": { acp: true } },
      content: [
        { type: "tool-call", toolCallId: "tc_2", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
        { type: "tool-result", toolCallId: "tc_2", toolName: "read", output: { status: "cancelled" } },
      ],
    };
    const withSeparateToolResult = [
      user1,
      partialWithToolCall,
      { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_1", toolName: "read", output: "ok" }] },
    ];

    expect(decideHistorySync([user1, partialWithToolCall], savedAfterUser1, { interrupted: true })).toEqual({
      kind: "changed",
    });
    expect(decideHistorySync(withSeparateToolResult, savedAfterUser1, { interrupted: true })).toEqual({
      kind: "changed",
    });
    expect(decideHistorySync([user1, acpPartialWithMatchedTool], savedAfterUser1, { interrupted: true })).toEqual({
      kind: "changed",
    });
  });

  test("keeps changed behavior when prefix changed or contains an unmatched tool call", () => {
    const editedUser1 = { role: "user", content: [{ type: "text", text: "first prompt edited" }] };
    expect(
      decideHistorySync([editedUser1, partialAssistantNoMarker], savedAfterUser1, { interrupted: true }),
    ).toEqual({ kind: "changed" });

    const prefixWithUnmatchedTool = [
      user1,
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "tc_unmatched", toolName: "read", input: {} }],
      },
      { role: "user", content: [{ type: "text", text: "follow up" }] },
    ];
    const savedWithUnmatched = fingerprintPromptGroups(prefixWithUnmatchedTool).map(({ hash, role }) => ({ hash, role }));
    expect(
      decideHistorySync([...prefixWithUnmatchedTool, partialAssistantNoMarker], savedWithUnmatched, { interrupted: true }),
    ).toEqual({ kind: "changed" });
  });

  test("continues interrupted ACP turns whose inline tool calls all completed and resets on synthetic aborts", () => {
    const acpAssistantWith = (content: any[]) => ({
      role: "assistant",
      providerMetadata: { "agy-client": { acp: true } },
      content,
    });
    const completedPlain = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_plain", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-result", toolCallId: "tc_plain", toolName: "read", output: { status: "completed", ok: true } },
    ]);
    const completedWrapped = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_wrapped", toolName: "subagent", input: {}, providerExecuted: true },
      { type: "tool-result", toolCallId: "tc_wrapped", toolName: "subagent", output: { type: "json", value: { sessionID: "ses_child" } } },
    ]);

    expect(decideHistorySync([user1, completedPlain], savedAfterUser1, { interrupted: true })).toEqual({
      kind: "continue",
    });
    expect(decideHistorySync([user1, completedWrapped], savedAfterUser1, { interrupted: true })).toEqual({
      kind: "continue",
    });
    expect(
      decideHistorySync(
        [
          user1,
          completedPlain,
          { role: "user", content: [{ type: "text", text: "external question" }] },
          { role: "assistant", content: [{ type: "text", text: "external model reply" }] },
        ],
        savedAfterUser1,
        { interrupted: true },
      ),
    ).toEqual({ kind: "catch-up", deltaStart: 2 });

    const cancelledWrapped = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_cancel", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      {
        type: "tool-result",
        toolCallId: "tc_cancel",
        toolName: "read",
        output: { type: "json", value: { status: "cancelled", message: "Tool call cancelled before completion." } },
      },
    ]);
    const unknownWrapped = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_unknown", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      {
        type: "tool-result",
        toolCallId: "tc_unknown",
        toolName: "read",
        output: {
          type: "json",
          value: { status: "unknown", message: "ACP did not report a final status for this tool call." },
        },
      },
    ]);
    const mixedCompletedAndCancelled = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_ok", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-call", toolCallId: "tc_cancel", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-result", toolCallId: "tc_ok", toolName: "read", output: { status: "completed", ok: true } },
      { type: "tool-result", toolCallId: "tc_cancel", toolName: "read", output: { status: "cancelled" } },
    ]);
    const mixedCompletedAndUnmatched = acpAssistantWith([
      { type: "tool-call", toolCallId: "tc_ok", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-call", toolCallId: "tc_missing", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
      { type: "tool-result", toolCallId: "tc_ok", toolName: "read", output: { status: "completed", ok: true } },
    ]);

    for (const message of [cancelledWrapped, unknownWrapped, mixedCompletedAndCancelled, mixedCompletedAndUnmatched]) {
      expect(decideHistorySync([user1, message], savedAfterUser1, { interrupted: true })).toEqual({ kind: "changed" });
    }
  });
});

const acpAssistant = (content: any[]) => ({
  role: "assistant",
  providerMetadata: { "agy-client": { acp: true } },
  content,
});
const userMessage = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const toolCallPart = (toolCallId: string) => ({
  type: "tool-call",
  toolCallId,
  toolName: "read",
  input: { path: `${toolCallId}.ts` },
  providerExecuted: true,
});
const toolResultMessage = (toolCallId: string) => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId, toolName: "read", output: { status: "ok" } }],
});
const savedCheckpoints = (prompt: readonly any[]) =>
  fingerprintPromptGroups(prompt).map(({ hash, role }) => ({ hash, role }));

describe("findSafeSyncBoundary", () => {
  const user1 = userMessage("read both files");
  const assistantCalls = acpAssistant([toolCallPart("tc_a"), toolCallPart("tc_b")]);
  const toolA = toolResultMessage("tc_a");
  const toolB = toolResultMessage("tc_b");
  const assistantReply = acpAssistant([{ type: "text", text: "read both" }]);
  const history = [user1, assistantCalls, toolA, toolB, assistantReply];
  const saved = savedCheckpoints(history);

  test("advances only once a tool-result closes every pending tool-call", () => {
    expect(findSafeSyncBoundary([user1], saved)).toBeUndefined();
    expect(findSafeSyncBoundary([user1, assistantCalls], saved)).toEqual({
      start: 1,
      matchedGroups: 1,
      history: saved.slice(0, 1),
    });
    expect(findSafeSyncBoundary([user1, assistantCalls, toolA], saved)?.matchedGroups).toBe(1);
    expect(findSafeSyncBoundary([user1, assistantCalls, toolA, toolB], saved)).toEqual({
      start: 4,
      matchedGroups: 4,
      history: saved.slice(0, 4),
    });
    expect(findSafeSyncBoundary(history, saved)?.matchedGroups).toBe(5);
  });

  test("keeps a trailing resubmitted identical user group outside the boundary", () => {
    const prior = [user1, assistantReply];
    const priorSaved = savedCheckpoints(prior);
    const resent = [user1, assistantReply, user1];
    expect(findSafeSyncBoundary(resent, priorSaved)).toEqual({
      start: 2,
      matchedGroups: 2,
      history: priorSaved,
    });
    expect(findSafeSyncBoundary([user1], savedCheckpoints([user1]))).toBeUndefined();
    expect(
      findSafeSyncBoundary(resent, savedCheckpoints(resent), { includeFinalUserGroup: true })?.matchedGroups,
    ).toBe(3);
  });

  test("stops at the first checkpoint that no longer matches, including role changes", () => {
    const edited = [userMessage("read one file"), ...history.slice(1)];
    expect(findSafeSyncBoundary(edited, saved)).toBeUndefined();
    expect(findSafeSyncBoundary(history, saved.slice(1))).toBeUndefined();
    expect(findSafeSyncBoundary(history, [])).toBeUndefined();
  });
});

const balancedHistoryCase = gen
  .tuple(gen.array(gen.bool(), { minLength: 1, maxLength: 5 }), gen.bool())
  .map(([toolFlags, resubmittedUser]) => {
    const prompt: any[] = [];
    for (const [index, hasTool] of toolFlags.entries()) {
      prompt.push(userMessage(`turn ${index}`));
      if (hasTool) {
        prompt.push(acpAssistant([toolCallPart(`tc_${index}`)]));
        prompt.push(toolResultMessage(`tc_${index}`));
      } else {
        prompt.push(acpAssistant([{ type: "text", text: `reply ${index}` }]));
      }
    }
    if (resubmittedUser) prompt.push(userMessage(`turn ${toolFlags.length}`));
    return { prompt, saved: savedCheckpoints(prompt) };
  });

propTest(
  "findSafeSyncBoundary returns a structural checkpoint prefix and keeps a final user group outside it",
  property(balancedHistoryCase, ({ prompt, saved }) => {
    const groups = fingerprintPromptGroups(prompt);
    const boundary = findSafeSyncBoundary(prompt, saved);
    if (groups[groups.length - 1].role === "user") {
      expect(boundary?.matchedGroups).toBe(groups.length - 1);
    } else {
      expect(boundary?.matchedGroups).toBe(groups.length);
    }
    if (boundary) {
      expect(boundary.history).toEqual(saved.slice(0, boundary.matchedGroups));
      expect(boundary.start).toBe(groups[boundary.matchedGroups - 1].end);
    }
  }),
);

describe("tool-boundary history safety", () => {
  test("decideHistorySync returns changed when catch-up would start after an unmatched tool-call", () => {
    const user1 = userMessage("run the tool");
    const saved = savedCheckpoints([user1]);
    const assistantCall = acpAssistant([toolCallPart("tc_1")]);
    expect(decideHistorySync([user1, assistantCall, toolResultMessage("tc_1")], saved)).toEqual({ kind: "changed" });

    const paired = acpAssistant([toolCallPart("tc_2"), { type: "tool-result", toolCallId: "tc_2", toolName: "read", output: "ok" }]);
    const externalReply = { role: "assistant", content: [{ type: "text", text: "external answer" }] };
    expect(decideHistorySync([user1, paired, externalReply], saved)).toEqual({ kind: "catch-up", deltaStart: 2 });
  });

  test("capHistoryWindowAtToolBoundary drops groups past the last closed tool pair", () => {
    const user1 = userMessage("reverted turn");
    const assistantCalls = acpAssistant([toolCallPart("tc_a"), toolCallPart("tc_b")]);
    const toolA = toolResultMessage("tc_a");
    const user2 = userMessage("next turn");
    const dangling = [user1, assistantCalls, toolA, user2];
    expect(capHistoryWindowAtToolBoundary(dangling, buildHistoryCheckpointWindow(dangling))).toEqual({
      checkpoints: savedCheckpoints([user1]),
      prefixCount: 0,
      prefixDigest: "",
      prefixMessages: 0,
    });

    const closed = [user1, assistantCalls, toolA, toolResultMessage("tc_b"), user2];
    expect(capHistoryWindowAtToolBoundary(closed, buildHistoryCheckpointWindow(closed))).toEqual(
      buildHistoryCheckpointWindow(closed),
    );
  });

  test("capHistoryWindowAtToolBoundary keeps bounded windows and saved user boundaries intact", () => {
    const prompt: any[] = [];
    for (let i = 0; i < 700; i++) {
      prompt.push(userMessage(`turn-${i}`));
      prompt.push(acpAssistant([{ type: "text", text: `reply-${i}` }]));
    }
    const window = buildHistoryCheckpointWindow(prompt);
    expect(window.prefixCount).toBeGreaterThan(0);
    expect(capHistoryWindowAtToolBoundary(prompt, window)).toEqual(window);
  });
});

const canonicalKey = gen.constantFrom("alpha", "beta", "gamma", "delta", "epsilon", "zeta");

const canonicalPrimitive = gen.oneOf(
  gen.int({ min: -1000, max: 1000 }),
  gen.constantFrom("text", "café", "日本語", "🚀", ""),
  gen.bool(),
  gen.constant(null),
);

const canonicalValue = gen.oneOf(
  canonicalPrimitive,
  gen.array(canonicalPrimitive, { minLength: 0, maxLength: 3 }),
  gen.dictionary(canonicalKey, canonicalPrimitive, { minLength: 0, maxLength: 3 }),
);

const canonicalObject = gen.dictionary(canonicalKey, canonicalValue, { minLength: 1, maxLength: 4 });

function reverseKeyOrder(value: any): any {
  if (Array.isArray(value)) return value.map(reverseKeyOrder);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).reverse()) out[key] = reverseKeyOrder(value[key]);
    return out;
  }
  return value;
}

propTest(
  "canonicalJson ignores key insertion order and marks circular references",
  property(gen.tuple(canonicalObject, gen.constantFrom("object", "array")), ([value, circularShape]) => {
    const reversed = reverseKeyOrder(value);
    expect(Object.keys(reversed)).toEqual(Object.keys(value).reverse());
    expect(canonicalJson(reversed)).toBe(canonicalJson(value));

    const circular: any = circularShape === "object" ? { beta: 2, alpha: 1, ...value } : [1, value];
    if (circularShape === "object") circular.self = circular;
    else circular.push(circular);
    let serialized = "";
    expect(() => {
      serialized = canonicalJson(circular);
    }).not.toThrow();
    expect(serialized).toContain("[Circular]");
  }),
);

const adsTemplate = gen.constantFrom(
  "file.txt:.env",
  ".env:$DATA",
  "src/app.ts:id_rsa",
  "dir:.ssh/file.txt",
  "notes.txt:secret.pem",
);

const adsCase = adsTemplate.flatMap((template) =>
  gen
    .tuple(
      gen.array(gen.bool(), { minLength: template.length, maxLength: template.length }),
      gen.constantFrom("/", "\\"),
    )
    .map(([mask, separator]) =>
      [...template]
        .map((char, index) => (mask[index] ? char.toUpperCase() : char.toLowerCase()))
        .join("")
        .replaceAll("/", separator),
    ),
);

propTest(
  "isSensitiveRelativePath detects NTFS alternate data stream credential paths",
  property(adsCase, (relativePath) => {
    expect(isSensitiveRelativePath(relativePath)).toBe(true);
  }),
);

describe("quota error parsing, classification, and cooldown duration formatting", () => {
  test("parseQuotaRetrySeconds parses Google/ACP durations, RetryDelay fields, and ISO timestamps", () => {
    const fixedNow = Date.parse("2026-12-12T03:00:00.000Z");

    expect(parseQuotaRetrySeconds("RESOURCE_EXHAUSTED (code 429): Please retry in 5h18m24s.", fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds('{"retryDelay": "19104s"}', fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds("RetryDelay: 19104s", fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds('{"retryDelay": "19104.2s"}', fixedNow)).toBe(19_105);
    expect(parseQuotaRetrySeconds("Retry-After: 120", fixedNow)).toBe(120);
    expect(parseQuotaRetrySeconds("Quota resets in 2h 15m.", fixedNow)).toBe(8_100);
    expect(parseQuotaRetrySeconds("Too many requests, try again in 120s", fixedNow)).toBe(120);
    expect(parseQuotaRetrySeconds("Rate limit reached (in 45m)", fixedNow)).toBe(2_700);
    expect(parseQuotaRetrySeconds("Quota resets in 1d 2h 30m 15s", fixedNow)).toBe(95_415);
    expect(parseQuotaRetrySeconds("Please wait 1 hour, 30 minutes and 10 seconds", fixedNow)).toBe(5_410);
    expect(parseQuotaRetrySeconds("Your quota will reset after 5h 18m 24s.", fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds("Quota resets at 2026-12-12T08:18:24Z", fixedNow)).toBe(19_104);
    expect(parseQuotaRetrySeconds('"quotaResetTimeStamp": "2026-12-12T04:30:00.000Z"', fixedNow)).toBe(5_400);
    expect(parseQuotaRetrySeconds("Retry-After: 2026-12-12T03:05:00Z", fixedNow)).toBe(300);
    // Explicit absolute reset timestamps win over stale relative duration prose in the same message.
    expect(
      parseQuotaRetrySeconds(
        "You have reached your 5-hour usage limit. It will reset in 5h18m24s. Resets at 2026-12-12T03:30:00Z",
        fixedNow,
      ),
    ).toBe(1_800);
    expect(
      parseQuotaRetrySeconds("Quota exceeded. Retry in 2h 15m (quotaResetTimeStamp: 2026-12-12T03:10:00Z)", fixedNow),
    ).toBe(600);

    // Non-duration or past/zero strings return undefined instead of fabricating a duration.
    expect(parseQuotaRetrySeconds("5-hour usage limit reached", fixedNow)).toBeUndefined();
    expect(parseQuotaRetrySeconds("API error (attempt 2): RESOURCE_EXHAUSTED (code 429)", fixedNow)).toBeUndefined();
    expect(parseQuotaRetrySeconds("RetryDelay: 0s", fixedNow)).toBeUndefined();
    expect(parseQuotaRetrySeconds("Quota resets at 2026-12-12T02:00:00Z", fixedNow)).toBeUndefined();
    expect(parseQuotaRetrySeconds("[2026-12-12T03:00:00Z] Error: rate limited in 3 attempts", fixedNow)).toBeUndefined();
    // Falls through zero retryDelay to a valid subsequent reset timestamp.
    expect(
      parseQuotaRetrySeconds('"retryDelay": "0s", "quotaResetTimeStamp": "2026-12-12T04:00:00Z"', fixedNow),
    ).toBe(3_600);
  });

  test("classifyQuotaError distinguishes unavailable/zero-quota, allowance, and burst errors", () => {
    const fixedNow = Date.parse("2026-12-12T03:00:00.000Z");

    expect(
      classifyQuotaError(
        "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-2.5-pro. Please retry in 10s.",
        fixedNow,
      ),
    ).toEqual({ kind: "unavailable", retrySeconds: 10 });

    expect(
      classifyQuotaError("This model is not available on your current plan. Upgrade to a paid tier.", fixedNow),
    ).toEqual({ kind: "unavailable" });

    expect(classifyQuotaError("5-hour usage limit reached. Please retry in 5h18m24s.", fixedNow)).toEqual({
      kind: "allowance",
      retrySeconds: 19_104,
    });

    expect(classifyQuotaError("5-hour usage limit reached", fixedNow)).toEqual({
      kind: "allowance",
    });

    expect(classifyQuotaError("Individual quota reached", fixedNow)).toEqual({
      kind: "allowance",
    });

    expect(classifyQuotaError("RESOURCE_EXHAUSTED (code 429): RetryDelay: 19104s", fixedNow)).toEqual({
      kind: "allowance",
      retrySeconds: 19_104,
    });

    expect(
      classifyQuotaError("Quota exceeded for quota metric 'Generate Content API requests per minute'. Retry in 15s.", fixedNow),
    ).toEqual({ kind: "burst", retrySeconds: 15 });

    expect(classifyQuotaError("Too many requests (code 429), try again in 120s", fixedNow)).toEqual({
      kind: "burst",
      retrySeconds: 120,
    });

    expect(classifyQuotaError("API error (attempt 1): RESOURCE_EXHAUSTED (code 429)", fixedNow)).toEqual({
      kind: "burst",
    });
  });

  test("formatCooldownDuration produces readable compact durations", () => {
    expect(formatCooldownDuration(0)).toBe("0s");
    expect(formatCooldownDuration(-10)).toBe("0s");
    expect(formatCooldownDuration(42)).toBe("42s");
    expect(formatCooldownDuration(60)).toBe("60s");
    expect(formatCooldownDuration(90)).toBe("1m 30s");
    expect(formatCooldownDuration(120)).toBe("2m");
    expect(formatCooldownDuration(2_700)).toBe("45m");
    expect(formatCooldownDuration(3_600)).toBe("1h");
    expect(formatCooldownDuration(8_100)).toBe("2h 15m");
    expect(formatCooldownDuration(19_104)).toBe("5h 18m");
    expect(formatCooldownDuration(86_400)).toBe("1d");
    expect(formatCooldownDuration(93_600)).toBe("1d 2h");
  });
});

describe("usage failure classification", () => {
  test("isQuotaFailureError separates 429/quota failures from 403/ToS and local errors", () => {
    for (const text of [
      "RESOURCE_EXHAUSTED (code 429): RetryDelay: 120s",
      "API error (attempt 2): too many requests",
      "Individual quota reached",
      "5-hour usage limit reached",
      "Quota exceeded for metric: generate_content_free_tier_requests",
      "rate limited",
    ]) {
      expect(isQuotaFailureError(text)).toBe(true);
    }
    for (const text of [
      "disabled in this account for violation of Terms of Service (code 403)",
      "PERMISSION_DENIED (code 403): quota project denied",
      "Antigravity CLI (\"agy\") was not found",
      "agy usage --json exited with code 1",
      "",
    ]) {
      expect(isQuotaFailureError(text)).toBe(false);
    }
  });
});

describe("bounded history checkpoints", () => {
  const acpReply = (text: string) => ({
    role: "assistant",
    content: [{ type: "text", text, providerOptions: { "agy-client": { acp: true } } }],
  });
  const externalReply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });

  const buildPrompt = (turns: number) => {
    const prompt: any[] = [];
    for (let i = 0; i < turns; i++) {
      prompt.push({ role: "user", content: [{ type: "text", text: `turn-${i}` }] });
      prompt.push(acpReply(`reply-${i}`));
    }
    return prompt;
  };

  test("sessions with more than 512 groups round-trip without duplicate catch-up handoffs", () => {
    const prompt = buildPrompt(700);
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [] });
    expect(window.checkpoints.length).toBe(512);
    expect(window.prefixCount).toBe(1_400 - 512);
    expect(window.prefixMessages).toBeGreaterThan(0);
    expect(window.prefixDigest).toMatch(/^[0-9a-f]{64}$/);

    // Reload: only the persisted window survives, then the ACP reply for the last turn arrives.
    const priorPrompt = [...prompt, acpReply("final")];
    const decision = decideHistorySync(priorPrompt, window.checkpoints, {
      interrupted: false,
      prefixCount: window.prefixCount,
      prefixDigest: window.prefixDigest,
      prefixMessages: window.prefixMessages,
    });
    expect(decision).toEqual({ kind: "continue" });
  });

  test("bounded checkpoints still detect prefix edits and external tail turns", () => {
    const prompt = buildPrompt(600);
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [] });
    const options = {
      interrupted: false,
      prefixCount: window.prefixCount,
      prefixDigest: window.prefixDigest,
      prefixMessages: window.prefixMessages,
    };

    const priorPrompt = [...prompt, acpReply("final")];
    const edited = [...priorPrompt];
    edited[0] = { role: "user", content: [{ type: "text", text: "tampered" }] };
    expect(decideHistorySync(edited, window.checkpoints, options)).toEqual({ kind: "changed" });

    const external = [...priorPrompt, externalReply("external turn")];
    expect(decideHistorySync(external, window.checkpoints, options)).toEqual({
      kind: "catch-up",
      deltaStart: priorPrompt.length,
    });
  });

  test("under-cap prompts keep the full checkpoint list and prefix grouping", () => {
    const prompt = buildPrompt(4);
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [] });
    expect(window).toEqual({
      checkpoints: fingerprintPromptGroups(prompt).map(({ hash, role }) => ({ hash, role })),
      prefixCount: 0,
      prefixDigest: "",
      prefixMessages: 0,
    });
    expect(decideHistorySync([...prompt, acpReply("final")], window.checkpoints, {})).toEqual({ kind: "continue" });
  });

  test("bounded checkpoints stay aligned when system messages are filtered between turns", () => {
    const prompt = [
      { role: "system", content: [{ type: "text", text: "system prompt" }] },
      ...buildPrompt(600),
    ];
    const window = buildHistoryCheckpointWindow(prompt, { savedPrefix: [] });
    const nextTurn = [...prompt, acpReply("final"), { role: "user", content: [{ type: "text", text: "next" }] }];
    const priorPrompt = extractPriorPromptMessages(nextTurn);
    expect(decideHistorySync(priorPrompt, window.checkpoints, {
      interrupted: false,
      prefixCount: window.prefixCount,
      prefixDigest: window.prefixDigest,
      prefixMessages: window.prefixMessages,
    })).toEqual({ kind: "continue" });
  });
});

describe("shell save pattern multiline and versioned interpreter guards", () => {
  const cwd = process.cwd();

  test("multiline commands never produce a save pattern", () => {
    for (const command of [
      "git status\ngit diff",
      "git status\rgit diff",
      "git status\r\ngit diff",
      "git status --short\nrm -rf /",
      'git commit -m "line1\nline2"',
      "git log --format=%H\nrm -rf /",
      'rg "a\nb" src',
      "git log\u000b--oneline",
    ]) {
      expect(deriveSafeShellSavePattern(command, cwd)).toBeUndefined();
    }
    expect(deriveSafeShellSavePattern("git status --short", cwd)).toBe("git status *");
  });

  test("versioned interpreter binaries are rejected as insecure save prefixes", () => {
    for (const command of [
      'python3.12 -c "print(1)"',
      "python3.12 -V",
      "python3.11 -m http.server",
      'node20 -e "process.exit(0)"',
      "ruby3.2 -e 1",
      "perl5 -e 1",
      "php8.3 -v",
      'python3.12.exe -c "print(1)"',
    ]) {
      expect(deriveSafeShellSavePattern(command, cwd)).toBeUndefined();
    }
    expect(deriveSafeShellSavePattern("python3 -V", cwd)).toBeUndefined();
  });
});

describe("capped tool input serialization", () => {
  test("truncation fallback always honors the maxChars bound", () => {
    const payloads = [
      { text: '"'.repeat(4_000) },
      { text: "\\".repeat(4_000) },
      { text: "\u0000".repeat(4_000) },
      { text: "😀".repeat(2_000) },
      { a: "x".repeat(6_000), b: "y".repeat(6_000) },
    ];
    for (const maxChars of [2, 8, 17, 18, 19, 31, 32, 33, 64, 100, 512, 8_192]) {
      for (const payload of payloads) {
        const serialized = serializeCappedToolInput(payload, { maxChars });
        expect(serialized.length).toBeLessThanOrEqual(maxChars);
        expect(() => JSON.parse(serialized)).not.toThrow();
      }
    }
  });
});

describe("agy usage quota fetch fallbacks", () => {
  test("only an unsupported --json flag justifies a second plain usage spawn", () => {
    expect(shouldFallbackToPlainAgyUsage(new Error('agy usage --json exited with code 1\nunknown flag: --json'))).toBe(true);
    expect(shouldFallbackToPlainAgyUsage(new Error("flag provided but not defined: -json"))).toBe(true);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json exited with code 1\nRESOURCE_EXHAUSTED (code 429)"))).toBe(false);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json exited with code 1\nPermission denied (code 403)"))).toBe(false);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json terminated by signal SIGTERM"))).toBe(false);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json exited with code 1\nunauthenticated: sign in"))).toBe(false);
    expect(shouldFallbackToPlainAgyUsage(new Error("agy usage --json stdout exceeded 1048576 bytes"))).toBe(false);
  });

  test("failed usage polls are negatively cached and cleared by clearAgyQuotaCache", async () => {
    const { fetchAgyQuotaStructured } = await import("../src/binary.js");
    const previousAgyBin = process.env.AGY_BIN;
    process.env.AGY_BIN = process.execPath;
    let spawns = 0;
    const usageRunner = async (args: readonly string[]): Promise<string> => {
      spawns += 1;
      if (args.includes("--json")) throw new Error("agy usage --json exited with code 1\nRESOURCE_EXHAUSTED (code 429)");
      throw new Error("plain usage must not be spawned for a quota failure");
    };
    try {
      clearAgyQuotaCache();
      await expect(fetchAgyQuotaStructured({ usageRunner })).rejects.toThrow(/RESOURCE_EXHAUSTED/);
      expect(spawns).toBe(1);
      // A sequential poll within the negative TTL must not spawn again.
      await expect(fetchAgyQuotaStructured({ usageRunner })).rejects.toThrow(/RESOURCE_EXHAUSTED/);
      expect(spawns).toBe(1);
      clearAgyQuotaCache();
      await expect(fetchAgyQuotaStructured({ usageRunner })).rejects.toThrow(/RESOURCE_EXHAUSTED/);
      expect(spawns).toBe(2);
    } finally {
      clearAgyQuotaCache();
      if (previousAgyBin === undefined) delete process.env.AGY_BIN;
      else process.env.AGY_BIN = previousAgyBin;
    }
  });
});

const FIXED_QUOTA_NOW_MS = Date.parse("2026-12-12T03:00:00.000Z");

const compoundDurationCase = gen
  .tuple(
    gen.int({ min: 0, max: 3 }),
    gen.int({ min: 0, max: 5 }),
    gen.int({ min: 0, max: 5 }),
    gen.int({ min: 0, max: 5 }),
    gen.constantFrom("", " ", ", ", " and "),
    gen.constantFrom(
      "Please retry in ",
      "Quota resets in ",
      "Try again after ",
      "Rate limit reached in ",
      "RetryDelay: ",
      '{"retryDelay": "',
    ),
  )
  .map(([days, hours, mins, rawSecs, sep, prefix]) => {
    const secs = days === 0 && hours === 0 && mins === 0 && rawSecs === 0 ? 1 : rawSecs;
    const parts: string[] = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0) parts.push(`${hours}h`);
    if (mins > 0) parts.push(`${mins}m`);
    if (secs > 0) parts.push(`${secs}s`);
    const suffix = prefix.startsWith("{") ? '"}' : ".";
    const expected = days * 86_400 + hours * 3_600 + mins * 60 + secs;
    return { text: `${prefix}${parts.join(sep)}${suffix}`, expected: expected as number | undefined };
  });

const structuredNumericRetryCase = gen
  .tuple(
    gen.int({ min: 1, max: 600 }),
    gen.constantFrom(0, 0.2, 0.75),
    gen.constantFrom("Retry-After: ", "RetryDelay: ", '{"retryDelay": "'),
  )
  .map(([whole, frac, prefix]) => {
    const total = whole + frac;
    const expected = Math.ceil(total);
    if (prefix === '{"retryDelay": "') {
      return { text: `${prefix}${total}s"}`, expected: expected as number | undefined };
    }
    if (prefix === "RetryDelay: ") {
      return { text: `${prefix}${total}s`, expected: expected as number | undefined };
    }
    return { text: `${prefix}${whole}`, expected: whole as number | undefined };
  });

const futureIsoRetryCase = gen
  .tuple(
    gen.oneOf(gen.constantFrom(1, 59, 60, 300, 3_600, 19_104), gen.int({ min: 1, max: 10_000 })),
    gen.constantFrom("Quota resets at ", '"quotaResetTimeStamp": "', "Retry-After: ", ""),
  )
  .map(([deltaSec, prefix]) => {
    const iso = new Date(FIXED_QUOTA_NOW_MS + deltaSec * 1000).toISOString();
    const suffix = prefix.endsWith('"') ? '"' : "";
    return { text: `${prefix}${iso}${suffix}`, expected: deltaSec as number | undefined };
  });

const nonDurationRetryCase = gen.oneOf(
  gen
    .constantFrom(
      "",
      "   ",
      "5-hour usage limit reached",
      "API error (attempt 2): RESOURCE_EXHAUSTED (code 429)",
      "RetryDelay: 0s",
      "Retry-After: 0",
      "Please retry in 0s",
      "[2026-12-12T03:00:00Z] Error: rate limited in 3 attempts",
    )
    .map((text) => ({ text, expected: undefined as number | undefined })),
  gen.int({ min: 0, max: 3_600 }).map((pastSec) => ({
    text: `Quota resets at ${new Date(FIXED_QUOTA_NOW_MS - pastSec * 1000).toISOString()}`,
    expected: undefined as number | undefined,
  })),
);

const quotaRetryCase = gen.oneOf(
  compoundDurationCase,
  structuredNumericRetryCase,
  futureIsoRetryCase,
  nonDurationRetryCase,
);

propTest(
  "parseQuotaRetrySeconds parses durations, structured delays, and future ISO timestamps, and rejects zero/past/non-duration text",
  property(quotaRetryCase, ({ text, expected }) => {
    expect(parseQuotaRetrySeconds(text, FIXED_QUOTA_NOW_MS)).toBe(expected);
  })
    .example([{ text: "RESOURCE_EXHAUSTED (code 429): Please retry in 5h18m24s.", expected: 19_104 }])
    .example([{ text: '{"retryDelay": "19104.2s"}', expected: 19_105 }])
    .example([{ text: '"retryDelay": "0s", "quotaResetTimeStamp": "2026-12-12T04:00:00Z"', expected: 3_600 }])
    .example([{ text: "5-hour usage limit reached", expected: undefined }])
    .example([{ text: "Quota resets at 2026-12-12T02:00:00Z", expected: undefined }]),
);

const quotaClassifyCase = gen.oneOf(
  gen
    .tuple(
      gen.constantFrom(
        "Quota exceeded for metric: free_tier_requests, limit: 0, model: gemini-2.5-pro.",
        "This model is not available on your current plan. Upgrade to a paid tier.",
        "model_not_available: zero-quota on this account",
      ),
      gen.constantFrom("", " Please retry in 10s.", " Too many requests. Retry in 600s."),
    )
    .map(([base, tail]) => ({ text: `${base}${tail}`, expectedKind: "unavailable" as const })),
  gen
    .tuple(
      gen.constantFrom(
        "5-hour usage limit reached",
        "Individual quota reached",
        "Daily quota exceeded",
        "QUOTA_EXHAUSTED",
      ),
      gen.constantFrom("", ". Please retry in 15s.", ". Please retry in 5h18m24s."),
    )
    .map(([base, tail]) => ({ text: `${base}${tail}`, expectedKind: "allowance" as const })),
  gen
    .tuple(
      gen.constantFrom("RESOURCE_EXHAUSTED (code 429)", "Too many requests (code 429)", "Rate limited"),
      gen.int({ min: 300, max: 3_600 }),
    )
    .map(([base, sec]) => ({ text: `${base}: RetryDelay: ${sec}s`, expectedKind: "allowance" as const })),
  gen
    .tuple(
      gen.constantFrom(
        "Quota exceeded for quota metric 'requests per minute'",
        "Too many requests (code 429)",
        "API error (attempt 1): RESOURCE_EXHAUSTED (code 429)",
      ),
      gen.oneOf(gen.constant(""), gen.int({ min: 1, max: 299 }).map((sec) => `. Retry in ${sec}s.`)),
    )
    .map(([base, tail]) => ({ text: `${base}${tail}`, expectedKind: "burst" as const })),
);

propTest(
  "classifyQuotaError partitions unavailable, allowance, and burst errors and preserves retrySeconds",
  property(quotaClassifyCase, ({ text, expectedKind }) => {
    const result = classifyQuotaError(text, FIXED_QUOTA_NOW_MS);
    const expectedRetry = parseQuotaRetrySeconds(text, FIXED_QUOTA_NOW_MS);
    expect(result.kind).toBe(expectedKind);
    expect(result.retrySeconds).toBe(expectedRetry);
    expect("retrySeconds" in result).toBe(expectedRetry !== undefined);
  })
    .example([
      {
        text: "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-2.5-pro. Please retry in 10s.",
        expectedKind: "unavailable",
      },
    ])
    .example([{ text: "5-hour usage limit reached. Please retry in 5h18m24s.", expectedKind: "allowance" }])
    .example([{ text: "RESOURCE_EXHAUSTED (code 429): RetryDelay: 19104s", expectedKind: "allowance" }])
    .example([{ text: "Too many requests (code 429), try again in 120s", expectedKind: "burst" }]),
);

const breakerMessageCase = gen.oneOf(
  gen
    .tuple(
      gen.constantFrom("", "API error: ", "PERMISSION_DENIED: "),
      gen.constantFrom(
        "disabled in this account for violation of Terms of Service",
        "DISABLED IN THIS ACCOUNT FOR VIOLATION OF TERMS OF SERVICE",
      ),
      gen.constantFrom("", " (code 403)", " — contact support"),
    )
    .map(([pre, core, post]) => ({
      message: `${pre}${core}${post}`,
      expectedTos: true,
      expectedGlobal: true,
    })),
  gen
    .tuple(
      gen.constantFrom("API error ", "Upstream "),
      gen.constantFrom("(code 403)", "PERMISSION_DENIED", "permission_denied"),
      gen.constantFrom("", ": access denied"),
    )
    .map(([pre, core, post]) => ({
      message: `${pre}${core}${post}`,
      expectedTos: false,
      expectedGlobal: true,
    })),
  gen
    .constantFrom(
      "RESOURCE_EXHAUSTED (code 429)",
      "5-hour usage limit reached",
      "Rate limit exceeded",
      "Temporary 503 failure",
      "",
    )
    .map((message) => ({
      message,
      expectedTos: false,
      expectedGlobal: false,
    })),
);

propTest(
  "isTosDisabledError and isGlobalBreakerError partition ToS, 403/PERMISSION_DENIED, and non-breaker messages",
  property(breakerMessageCase, ({ message, expectedTos, expectedGlobal }) => {
    const isTos = isTosDisabledError(message);
    const isGlobal = isGlobalBreakerError(message);
    expect(isTos).toBe(expectedTos);
    expect(isGlobal).toBe(expectedGlobal);
    if (isTos) expect(isGlobal).toBe(true);
  })
    .example([
      {
        message: "Antigravity has been disabled in this account for violation of Terms of Service",
        expectedTos: true,
        expectedGlobal: true,
      },
    ])
    .example([{ message: "API error (attempt 1): PERMISSION_DENIED (code 403)", expectedTos: false, expectedGlobal: true }])
    .example([{ message: "RESOURCE_EXHAUSTED (code 429)", expectedTos: false, expectedGlobal: false }]),
);

const cooldownSecondsGen = gen.oneOf(
  gen.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100, -0.5, 0, 0.1, 0.9, 1, 59, 60, 61, 120, 3_599, 3_600, 3_660, 86_399, 86_400, 90_000),
  gen.int({ min: 1, max: 200_000 }),
);

propTest(
  "formatCooldownDuration never emits NaN and formats compact durations consistently across all boundaries",
  property(cooldownSecondsGen, (seconds) => {
    const out = formatCooldownDuration(seconds);
    expect(out).not.toContain("NaN");
    expect(out).not.toContain("Infinity");
    expect(out).not.toContain("-");
    if (!Number.isFinite(seconds) || seconds <= 0) {
      expect(out).toBe("0s");
      return;
    }
    const total = Math.ceil(seconds);
    if (total <= 60) {
      expect(out).toBe(`${total}s`);
    } else if (total < 3_600) {
      expect(out).toMatch(/^\d+m(?: \d+s)?$/);
      expect(parseQuotaRetrySeconds(`retry in ${out}`, FIXED_QUOTA_NOW_MS)).toBe(total);
    } else if (total < 86_400) {
      expect(out).toMatch(/^\d+h(?: \d+m)?$/);
      const expectedHours = Math.floor(total / 3_600);
      const expectedMins = Math.floor((total % 3_600) / 60);
      expect(out).toBe(expectedMins > 0 ? `${expectedHours}h ${expectedMins}m` : `${expectedHours}h`);
    } else {
      expect(out).toMatch(/^\d+d(?: \d+h)?$/);
      const expectedDays = Math.floor(total / 86_400);
      const expectedHours = Math.floor((total % 86_400) / 3_600);
      expect(out).toBe(expectedHours > 0 ? `${expectedDays}d ${expectedHours}h` : `${expectedDays}d`);
    }
  })
    .example([0])
    .example([-10])
    .example([Number.NaN])
    .example([60])
    .example([61])
    .example([3_600])
    .example([19_104])
    .example([86_400]),
);

const titleWord = gen.constantFrom(
  "fix",
  "audit",
  "session",
  "bridge",
  "quota",
  "retry,",
  "fallback:",
  "timeout;",
  "check!",
  "ready?",
  "step-",
  "done.",
  "café",
  "日本語",
);

const titlePhrase = gen
  .array(titleWord, { minLength: 1, maxLength: 14 })
  .map((words) => words.join(" "));

const titleCase = gen.oneOf(
  gen
    .tuple(titlePhrase, gen.constantFrom("string", "parts"), gen.bool())
    .map(([phrase, contentShape, includeLeadingNonUser]) => {
      const userMsg =
        contentShape === "string"
          ? { role: "user", content: `  ${phrase.replaceAll(" ", "  \n ")}  ` }
          : { role: "user", content: [{ type: "text", text: phrase }] };
      const messages = includeLeadingNonUser
        ? [{ role: "system", content: "You are helpful." }, { role: "assistant", content: "ignored" }, userMsg]
        : [userMsg];
      return { messages, expectedSource: phrase.replace(/\s+/g, " ").trim() as string | undefined };
    }),
  gen
    .tuple(titlePhrase, gen.bool())
    .map(([phrase, withLeadIn]) => ({
      messages: [
        {
          role: "user",
          content: withLeadIn
            ? `Here is the first message of the conversation:\n<message>\n${phrase}\n</message>`
            : `<message>${phrase}</message>`,
        },
      ],
      expectedSource: phrase.replace(/\s+/g, " ").trim() as string | undefined,
    })),
  gen
    .tuple(titlePhrase, titlePhrase, gen.bool())
    .map(([orig, recentUser, withLeadIn]) => ({
      messages: [
        {
          role: "user",
          content: `${withLeadIn ? "Here is the conversation so far:\n" : ""}<conversation>\nOriginal request: ${orig}\nRecent conversation:\nUser: ${recentUser}\nAssistant: Done.\n</conversation>`,
        },
      ],
      expectedSource: orig.replace(/\s+/g, " ").trim() as string | undefined,
    })),
  gen
    .tuple(titlePhrase, gen.bool())
    .map(([recentUser, withLeadIn]) => ({
      messages: [
        {
          role: "user",
          content: `${withLeadIn ? "Here is the conversation so far:\n" : ""}<conversation>\nRecent conversation:\nAssistant: Ready.\nUser: ${recentUser}\n</conversation>`,
        },
      ],
      expectedSource: recentUser.replace(/\s+/g, " ").trim() as string | undefined,
    })),
  gen
    .constantFrom(
      [],
      [{ role: "system", content: "sys" }],
      [{ role: "assistant", content: "hello" }],
      [{ role: "user", content: "   \n\t  " }],
      [{ role: "user", content: "<conversation>\n   \n</conversation>" }],
      [{ role: "user", content: [{ type: "file", filename: "a.txt" }] }],
    )
    .map((messages) => ({ messages, expectedSource: undefined as string | undefined })),
);

propTest(
  "summarizeTitleFromMessages unwraps conversation/message prompts, trims cleanly at word boundaries, and returns undefined on blank inputs",
  property(titleCase, ({ messages, expectedSource }) => {
    const title = summarizeTitleFromMessages(messages);
    if (expectedSource === undefined) {
      expect(title).toBeUndefined();
      return;
    }
    expect(title).toBeDefined();
    const actual = title!;
    expect(actual.length).toBeGreaterThan(0);
    expect(actual.length).toBeLessThanOrEqual(60);
    expect(actual).toBe(actual.trim());
    expect(actual).not.toMatch(/[\r\n]|\s{2,}/);
    expect(actual).not.toContain("<conversation>");
    expect(actual).not.toContain("</conversation>");
    expect(actual).not.toContain("<message>");
    expect(actual).not.toContain("</message>");
    expect(actual).not.toContain("Original request:");

    if (expectedSource.length <= 60) {
      expect(actual).toBe(expectedSource);
    } else {
      expect(actual.endsWith("...")).toBe(true);
      const head = actual.slice(0, -3);
      expect(head.length).toBeGreaterThan(0);
      expect(head).not.toMatch(/[\s,.;:!?-]$/);
      const slice = expectedSource.slice(0, 57);
      const lastSpace = slice.lastIndexOf(" ");
      const expectedHead = (lastSpace >= 24 ? slice.slice(0, lastSpace) : slice).replace(/[\s,.;:!?-]+$/, "");
      expect(actual).toBe(`${expectedHead || slice.trimEnd()}...`);
    }
  })
    .example([
      {
        messages: [
          {
            role: "user",
            content:
              "Here is the conversation so far:\n<conversation>\nOriginal request: Investigate intermittent authentication timeout, retry, and fallback behavior in session bridge\nRecent conversation:\nUser: follow up\n</conversation>",
          },
        ],
        expectedSource:
          "Investigate intermittent authentication timeout, retry, and fallback behavior in session bridge",
      },
    ])
    .example([
      {
        messages: [{ role: "user", content: "<conversation>\n   \n</conversation>" }],
        expectedSource: undefined,
      },
    ]),
);

const VALID_UNIFIED_FINISH_REASONS = new Set<UnifiedFinishReason>(["stop", "length", "content-filter", "error", "other"]);

const stopReasonInput = gen.oneOf(
  gen.constant(undefined as string | undefined),
  gen.constantFrom("", "   ", "\t\n"),
  gen.constantFrom("end_turn", "cancelled", "max_turn_requests", "max_tokens", "refusal", "error"),
  gen
    .constantFrom("end_turn", "cancelled", "max_tokens", "refusal", "error", "custom_stop")
    .map((reason) => `  ${reason}  `),
  gen.string({ maxLength: 24 }),
);

propTest(
  "mapAcpStopReason is total over arbitrary strings and returns a valid UnifiedFinishReason",
  property(stopReasonInput, (raw) => {
    const mapped = mapAcpStopReason(raw);
    expect(VALID_UNIFIED_FINISH_REASONS.has(mapped.unified)).toBe(true);
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) {
      expect(mapped).toEqual({ unified: "stop", raw: "end_turn" });
      return;
    }
    expect(mapped.raw).toBe(trimmed);
    if (trimmed === "max_tokens") expect(mapped.unified).toBe("length");
    else if (trimmed === "refusal") expect(mapped.unified).toBe("content-filter");
    else if (trimmed === "error") expect(mapped.unified).toBe("error");
    else expect(mapped.unified).toBe("stop");
  })
    .example([undefined])
    .example(["   "])
    .example(["max_tokens"])
    .example(["refusal"])
    .example(["error"])
    .example(["cancelled"])
    .example(["unknown_reason"]),
);

const upstreamSecretGen = gen
  .tuple(
    gen.constantFrom("ghp_", "Bearer ", "sk-", "AIza"),
    gen.string({ charset: "alphanumeric", minLength: 24, maxLength: 32 }),
  )
  .map(([prefix, body]) => ({ full: `${prefix}${body}`, secret: body }));

const upstreamErrorSpecGen = gen.constantFrom(
  {
    template: "prompt is too long for this model",
    statusCode: 400,
    errorCode: "context_length_exceeded",
    expectNoRetryAfter: false,
  },
  {
    template: "413 payload too large",
    statusCode: 413,
    errorCode: "request_too_large",
    expectNoRetryAfter: false,
  },
  {
    template: "Request blocked by content filtering",
    statusCode: 400,
    errorCode: "content_policy_violation",
    expectNoRetryAfter: false,
  },
  {
    template: "disabled in this account for violation of Terms of Service. Retry in 60s.",
    statusCode: 403,
    errorCode: "permission_denied",
    expectNoRetryAfter: true,
  },
  {
    template: "PERMISSION_DENIED (code 403)",
    statusCode: 403,
    errorCode: "permission_denied",
    expectNoRetryAfter: false,
  },
  {
    template: "401 unauthenticated: invalid api key",
    statusCode: 401,
    errorCode: "authentication_error",
    expectNoRetryAfter: false,
  },
  {
    template: "RESOURCE_EXHAUSTED (code 429): Too many requests, retry in 15s",
    statusCode: 429,
    errorCode: "rate_limit_exceeded",
    expectNoRetryAfter: false,
  },
  {
    template: "429 5-hour usage limit reached, retry in 600s",
    statusCode: 429,
    errorCode: "insufficient_quota",
    expectNoRetryAfter: false,
  },
  {
    template: "503 service unavailable",
    statusCode: 503,
    errorCode: "overloaded_error",
    expectNoRetryAfter: false,
  },
  {
    template: "529 overloaded",
    statusCode: 529,
    errorCode: "overloaded_error",
    expectNoRetryAfter: false,
  },
  {
    template: "504 gateway timeout",
    statusCode: 504,
    errorCode: "server_error",
    expectNoRetryAfter: false,
  },
  {
    template: "404 unknown model key",
    statusCode: 404,
    errorCode: "model_not_found",
    expectNoRetryAfter: false,
  },
  {
    template: "400 INVALID_ARGUMENT",
    statusCode: 400,
    errorCode: "invalid_request_error",
    expectNoRetryAfter: false,
  },
  {
    template: "upstream 502 failure",
    statusCode: 502,
    errorCode: "server_error",
    expectNoRetryAfter: false,
  },
  {
    template: "unexpected upstream failure",
    statusCode: 500,
    errorCode: "server_error",
    expectNoRetryAfter: false,
  },
);

const upstreamErrorCase = gen
  .tuple(
    upstreamErrorSpecGen,
    upstreamSecretGen,
    gen.constantFrom("error", "string", "retryable-api-error", "non-retryable-api-error"),
    gen.constantFrom(undefined, -5, 0, Number.NaN, 12.2),
  )
  .map(([spec, secret, wrapper, directRetryAfter]) => ({ spec, secret, wrapper, directRetryAfter }));

propTest(
  "toUpstreamApiCallError and createAcpApiCallError always return non-retryable APICallError and scrub embedded secrets",
  property(upstreamErrorCase, ({ spec, secret, wrapper, directRetryAfter }) => {
    const rawMessage = `${spec.template} (${secret.full})`;
    if (wrapper === "retryable-api-error") {
      const input = new APICallError({
        message: spec.template,
        url: "acp://agy",
        requestBodyValues: {},
        statusCode: 200,
        isRetryable: true,
      });
      const out = toUpstreamApiCallError(input);
      expect(APICallError.isInstance(out)).toBe(true);
      expect(out.isRetryable).toBe(false);
      expect(out.statusCode).toBe(500);
      expect(out.cause).toBe(input);
      return;
    }
    if (wrapper === "non-retryable-api-error") {
      const input = createAcpApiCallError({
        message: rawMessage,
        statusCode: spec.statusCode,
        errorCode: spec.errorCode,
        retryAfterSeconds: directRetryAfter,
      });
      expect(input.isRetryable).toBe(false);
      expect(input.message).not.toContain(secret.secret);
      expect(input.responseBody ?? "").not.toContain(secret.secret);
      if (typeof directRetryAfter === "number" && Number.isFinite(directRetryAfter) && directRetryAfter > 0) {
        expect(input.responseHeaders?.["retry-after"]).toBe(String(Math.ceil(directRetryAfter)));
      } else {
        expect(input.responseHeaders?.["retry-after"]).toBeUndefined();
      }
      expect(toUpstreamApiCallError(input)).toBe(input);
      return;
    }

    const input = wrapper === "error" ? new Error(rawMessage) : rawMessage;
    const out = toUpstreamApiCallError(input);
    expect(APICallError.isInstance(out)).toBe(true);
    expect(out.isRetryable).toBe(false);
    expect(out.statusCode).toBe(spec.statusCode);
    expect(out.message).not.toContain(secret.secret);
    expect(out.responseBody ?? "").not.toContain(secret.secret);
    const parsedBody = JSON.parse(out.responseBody ?? "{}") as { error?: { code?: string; message?: string } };
    expect(parsedBody.error?.code).toBe(spec.errorCode);
    if (spec.expectNoRetryAfter) {
      expect(out.responseHeaders?.["retry-after"]).toBeUndefined();
    }
  })
    .example([
      {
        spec: {
          template: "disabled in this account for violation of Terms of Service. Retry in 60s.",
          statusCode: 403,
          errorCode: "permission_denied",
          expectNoRetryAfter: true,
        },
        secret: { full: "Bearer SuperSecretToken1234567890abcd", secret: "SuperSecretToken1234567890abcd" },
        wrapper: "error",
        directRetryAfter: undefined,
      },
    ])
    .example([
      {
        spec: {
          template: "RESOURCE_EXHAUSTED (code 429): Too many requests, retry in 15s",
          statusCode: 429,
          errorCode: "rate_limit_exceeded",
          expectNoRetryAfter: false,
        },
        secret: { full: "ghp_1234567890abcdef1234567890abcd", secret: "1234567890abcdef1234567890abcd" },
        wrapper: "non-retryable-api-error",
        directRetryAfter: 15.2,
      },
    ]),
);

const interruptedHistoryCase = gen
  .tuple(
    gen.array(historyText, { minLength: 1, maxLength: 3 }),
    gen.array(historyText, { minLength: 1, maxLength: 3 }),
    gen.constantFrom(
      "trailing-text-only",
      "external-after-partial",
      "partial-with-unmatched-tool-call",
      "partial-with-matched-acp-tool",
      "partial-with-completed-acp-tool",
      "partial-with-separate-tool-result",
      "unmatched-tool-in-prefix",
      "mutated-prefix",
    ),
  )
  .map(([prefixTexts, partialTexts, scenario]) => ({ prefixTexts, partialTexts, scenario }));

propTest(
  "decideHistorySync handles interrupted partial assistant turns, external catch-up, and tool-call safety",
  property(interruptedHistoryCase, ({ prefixTexts, partialTexts, scenario }) => {
    const prefix: any[] = [];
    for (const [index, text] of prefixTexts.entries()) {
      prefix.push({ role: "user", content: [{ type: "text", text: `turn ${index}: ${text}` }] });
      if (index < prefixTexts.length - 1) {
        prefix.push({
          role: "assistant",
          providerMetadata: { "agy-client": { sessionID: `s${index}` } },
          content: [{ type: "text", text: `reply ${index}` }],
        });
      }
    }
    const partials = partialTexts.map((text, index) => ({
      role: "assistant",
      content: [{ type: "text", text: `partial ${index}: ${text}` }],
    }));

    if (scenario === "unmatched-tool-in-prefix") {
      const prefixWithUnmatched = [
        ...prefix,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "tc_unmatched", toolName: "read", input: { path: "a.ts" } }],
        },
        { role: "user", content: [{ type: "text", text: "follow up" }] },
      ];
      const saved = fingerprintPromptGroups(prefixWithUnmatched).map(({ hash, role }) => ({ hash, role }));
      expect(decideHistorySync([...prefixWithUnmatched, ...partials], saved, { interrupted: true })).toEqual({
        kind: "changed",
      });
      return;
    }

    const saved = fingerprintPromptGroups(prefix).map(({ hash, role }) => ({ hash, role }));

    if (scenario === "trailing-text-only") {
      expect(decideHistorySync([...prefix, ...partials], saved, { interrupted: true })).toEqual({ kind: "continue" });
      expect(decideHistorySync([...prefix, ...partials], saved)).toEqual({
        kind: "catch-up",
        deltaStart: prefix.length,
      });
      return;
    }

    if (scenario === "external-after-partial") {
      const prior = [
        ...prefix,
        ...partials,
        { role: "user", content: [{ type: "text", text: "external follow-up" }] },
        { role: "assistant", content: [{ type: "text", text: "external reply" }] },
      ];
      expect(decideHistorySync(prior, saved, { interrupted: true })).toEqual({
        kind: "catch-up",
        deltaStart: prefix.length + partials.length,
      });
      return;
    }

    if (scenario === "partial-with-unmatched-tool-call") {
      const partialWithTool = {
        role: "assistant",
        content: [
          { type: "text", text: "running tool..." },
          { type: "tool-call", toolCallId: "tc_1", toolName: "read", input: { path: "README.md" } },
        ],
      };
      expect(decideHistorySync([...prefix, partialWithTool], saved, { interrupted: true })).toEqual({
        kind: "changed",
      });
      return;
    }

    if (scenario === "partial-with-matched-acp-tool") {
      const acpPartialWithMatchedTool = {
        role: "assistant",
        providerMetadata: { "agy-client": { acp: true } },
        content: [
          { type: "tool-call", toolCallId: "tc_2", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
          { type: "tool-result", toolCallId: "tc_2", toolName: "read", output: { status: "cancelled" } },
        ],
      };
      expect(decideHistorySync([...prefix, acpPartialWithMatchedTool], saved, { interrupted: true })).toEqual({
        kind: "changed",
      });
      return;
    }

    if (scenario === "partial-with-completed-acp-tool") {
      const acpPartialWithCompletedTool = {
        role: "assistant",
        providerMetadata: { "agy-client": { acp: true } },
        content: [
          { type: "tool-call", toolCallId: "tc_4", toolName: "read", input: { path: "README.md" }, providerExecuted: true },
          { type: "tool-result", toolCallId: "tc_4", toolName: "read", output: { status: "completed", ok: true } },
        ],
      };
      expect(decideHistorySync([...prefix, acpPartialWithCompletedTool], saved, { interrupted: true })).toEqual({
        kind: "continue",
      });
      return;
    }

    if (scenario === "partial-with-separate-tool-result") {
      const prior = [
        ...prefix,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "tc_3", toolName: "read", input: { path: "README.md" } }],
        },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "tc_3", toolName: "read", output: "ok" }] },
      ];
      expect(decideHistorySync(prior, saved, { interrupted: true })).toEqual({ kind: "changed" });
      return;
    }

    const mutated = prefix.map((msg, index) =>
      index === 0 ? { ...msg, content: [{ type: "text", text: `${msg.content[0].text} edited` }] } : msg,
    );
    expect(decideHistorySync([...mutated, ...partials], saved, { interrupted: true })).toEqual({ kind: "changed" });
  })
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply before cancel"], scenario: "trailing-text-only" }])
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply"], scenario: "external-after-partial" }])
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply"], scenario: "partial-with-unmatched-tool-call" }])
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply"], scenario: "partial-with-completed-acp-tool" }])
    .example([{ prefixTexts: ["first prompt"], partialTexts: ["partial reply"], scenario: "unmatched-tool-in-prefix" }]),
);

import type { AcpSessionUpdate } from "./acp-client.js";
import { scrubSecrets } from "./binary.js";
import { canonicalizePluginMcpToolName, isCodeModeToolName } from "./session-permissions.js";

export const GENERIC_CALL_MCP_TITLE_RE = /^(?:run\s+)?call[_\s-]?mcp[_\s-]?tool$/i;

/** Unwraps ACP's lazy `call_mcp_tool` wrapper (`{ ServerName, ToolName, Arguments }`) into `mcp_<server>_<tool>` and top-level arguments. */
export function unwrapLazyMcpToolCall(
  rawName: string,
  rawInput: unknown,
): { readonly effectiveName: string; readonly effectiveInput: unknown; readonly unwrapped: boolean } {
  if (rawName.trim().toLowerCase() !== "call_mcp_tool") {
    return { effectiveName: rawName, effectiveInput: rawInput, unwrapped: false };
  }
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { effectiveName: rawName, effectiveInput: rawInput, unwrapped: false };
  }
  const obj = rawInput as Record<string, unknown>;
  const serverName = canonicalizePluginMcpToolName(typeof obj.ServerName === "string" ? obj.ServerName : "");
  const toolName = typeof obj.ToolName === "string" ? obj.ToolName.trim() : "";
  if (!serverName || !toolName) {
    return { effectiveName: rawName, effectiveInput: rawInput, unwrapped: false };
  }
  const effectiveInput = obj.Arguments !== undefined && obj.Arguments !== null ? obj.Arguments : {};
  return {
    effectiveName: `mcp_${serverName}_${toolName}`,
    effectiveInput,
    unwrapped: true,
  };
}

export const QUESTION_TOOL_DISPLAY_NAME = "ask question";

const ACP_TOOL_DISPLAY_NAME_MAP: Readonly<Record<string, string>> = {
  run_command: "shell",
  read_file: "read",
  view_file: "read",
  view_file_outline: "read",
  view_code_item: "read",
  grep_search: "grep",
  find_by_name: "glob",
  list_dir: "glob",
  edit_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  write_file: "write",
  write_to_file: "write",
  search_web: "websearch",
  read_url_content: "webfetch",
  ask_question: QUESTION_TOOL_DISPLAY_NAME,
};

const ACP_KIND_DISPLAY_NAME_MAP: Readonly<Record<string, string>> = {
  execute: "shell",
  read: "read",
  edit: "edit",
  search: "grep",
  fetch: "webfetch",
};

const toWords = (raw: string): string =>
  raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Normalizes raw ACP and MCP tool names into concise OpenCode display names. */
export function normalizeToolDisplayName(rawName: string, kind?: string): string {
  const trimmed = canonicalizePluginMcpToolName(rawName);
  if (!trimmed) {
    const kindKey = typeof kind === "string" ? kind.trim().toLowerCase() : "";
    return (kindKey && ACP_KIND_DISPLAY_NAME_MAP[kindKey]) || "tool";
  }
  const lower = trimmed.toLowerCase();
  if (lower === "update_steps") return "steps";
  if (lower === "mcp_opencode-subagent_run" || lower === "mcp_opencode-delegate_run") return "subagent";
  if (lower === "mcp_opencode-subagent_cancel" || lower === "mcp_opencode-delegate_cancel") return "subagent cancel";
  if (lower === "mcp_opencode-skill_load") return "skill";
  if (lower === "mcp_opencode-skill_list") return "skill list";
  if (lower === "mcp_opencode-worktree_worktree_list") return "worktree list";
  if (lower === "mcp_opencode-worktree_worktree_create") return "worktree create";
  if (lower === "mcp_opencode-worktree_worktree_remove") return "worktree remove";
  if (lower === "mcp_opencode-worktree_session_move") return "session move";
  if (lower === "exit_plan_mode") return "plan handoff";
  if (isCodeModeToolName(trimmed)) return "code mode";
  const mappedBuiltin = ACP_TOOL_DISPLAY_NAME_MAP[lower];
  if (mappedBuiltin) return mappedBuiltin;
  if (lower.startsWith("mcp_")) {
    const rest = trimmed.slice(4);
    const sep = rest.indexOf("_");
    if (sep > 0 && sep < rest.length - 1) return `${toWords(rest.slice(0, sep))}: ${toWords(rest.slice(sep + 1))}`;
  }
  return toWords(trimmed) || "tool";
}

export type NormalizedStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface NormalizedStep {
  readonly title: string;
  readonly status: NormalizedStepStatus;
}

const MAX_NORMALIZED_STEPS = 50;

const STEP_STATUS_GLYPH: Readonly<Record<NormalizedStepStatus, string>> = {
  done: "[x]",
  in_progress: "[~]",
  pending: "[ ]",
  skipped: "[-]",
  failed: "[!]",
};

export const SUPPRESSED_ACP_UI_TOOLS = new Set(["update_focus"]);

function normalizeStepStatus(raw: unknown): NormalizedStepStatus {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  switch (value) {
    case "done":
    case "completed":
    case "complete":
      return "done";
    case "in_progress":
    case "in-progress":
    case "inprogress":
    case "running":
    case "active":
      return "in_progress";
    case "skipped":
    case "cancelled":
    case "canceled":
      return "skipped";
    case "failed":
    case "error":
      return "failed";
    default:
      return "pending";
  }
}

export function extractStepsFromPayload(raw: unknown): NormalizedStep[] | undefined {
  let rawList: readonly unknown[] | undefined;
  if (Array.isArray(raw)) {
    rawList = raw;
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    rawList = Array.isArray(obj.steps) ? obj.steps : Array.isArray(obj.entries) ? obj.entries : undefined;
  }
  if (rawList === undefined) return undefined;
  const steps: NormalizedStep[] = [];
  for (const item of rawList) {
    if (steps.length >= MAX_NORMALIZED_STEPS) break;
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const rawTitle =
      typeof record.title === "string" ? record.title : typeof record.content === "string" ? record.content : "";
    const title = scrubSecrets(rawTitle).replace(/\s+/g, " ").trim().slice(0, 200);
    if (!title) continue;
    steps.push({ title, status: normalizeStepStatus(record.status) });
  }
  return steps;
}

export function stepsSignature(steps: readonly NormalizedStep[]): string {
  return JSON.stringify(steps);
}

export function formatStepsTitle(steps: readonly NormalizedStep[]): string {
  if (steps.length === 0) return "Steps";
  const total = steps.length;
  const active = steps.map((step, index) => ({ step, num: index + 1 })).filter((x) => x.step.status === "in_progress");
  const doneCount = steps.filter((s) => s.status === "done").length;
  const skippedCount = steps.filter((s) => s.status === "skipped").length;
  const failed = steps.filter((s) => s.status === "failed");
  let raw: string;
  if (active.length === 1) {
    raw = `${active[0].num}/${total} · ${active[0].step.title}`;
  } else if (active.length > 1) {
    raw = `${doneCount}/${total} done · ${active.length} active: ${active.map((x) => x.step.title).join(", ")}`;
  } else if (failed.length > 0) {
    raw = `${doneCount}/${total} done · Failed: ${failed[0].title}`;
  } else if (doneCount + skippedCount === total) {
    raw = skippedCount > 0 ? `${doneCount}/${total} done (${skippedCount} skipped)` : `${doneCount}/${total} · All steps done`;
  } else {
    const next = steps.find((s) => s.status === "pending");
    raw = `${doneCount}/${total} done${next ? ` · Next: ${next.title}` : ""}`;
  }
  return scrubSecrets(raw).slice(0, 120);
}

export function formatStepsChecklist(steps: readonly NormalizedStep[]): string {
  return steps.map((s) => `${STEP_STATUS_GLYPH[s.status]} ${s.title}`).join("\n");
}

export type NormalizedTodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface NormalizedTodo {
  readonly content: string;
  readonly status: NormalizedTodoStatus;
}

const TODO_STATUS_BY_STEP_STATUS: Readonly<Record<NormalizedStepStatus, NormalizedTodoStatus>> = {
  done: "completed",
  in_progress: "in_progress",
  pending: "pending",
  skipped: "cancelled",
  failed: "cancelled",
};

const FAILED_STEP_CONTENT_PREFIX = "[failed] ";

/** Maps normalized ACP steps to OpenCode's `todowrite` `{ content, status }` item contract. */
export function toOpenCodeTodos(steps: readonly NormalizedStep[]): NormalizedTodo[] {
  return steps.map((step) => ({
    content:
      step.status === "failed" && !step.title.startsWith(FAILED_STEP_CONTENT_PREFIX)
        ? `${FAILED_STEP_CONTENT_PREFIX}${step.title}`
        : step.title,
    status: TODO_STATUS_BY_STEP_STATUS[step.status],
  }));
}

export function deriveToolTitle(update: AcpSessionUpdate, fallbackName: string, isCodeMode = false): string {
  const raw = update.rawInput ?? update.args;
  const rawObj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  const rawTitle = typeof update.title === "string" ? update.title.trim() : "";
  if (fallbackName === "plan handoff" && (!rawTitle || /^(?:run\s+)?exit_plan_mode$/i.test(rawTitle))) {
    return "Hand off plan to execution";
  }
  const isGenericMcpTitle =
    !rawTitle ||
    GENERIC_CALL_MCP_TITLE_RE.test(rawTitle) ||
    rawTitle.toLowerCase() === fallbackName.toLowerCase();
  if (fallbackName === "skill" && isGenericMcpTitle) {
    const skillId = typeof rawObj?.id === "string" ? rawObj.id.trim() : "";
    const skillFile = typeof rawObj?.file === "string" ? rawObj.file.trim() : "";
    if (skillId && skillFile) return scrubSecrets(`${skillId} (${skillFile})`).slice(0, 120);
    if (skillId) return scrubSecrets(skillId).slice(0, 120);
  }
  if (fallbackName === "skill list" && isGenericMcpTitle) {
    return "List OpenCode skills";
  }
  if (fallbackName === "worktree list" && isGenericMcpTitle) {
    return "List OpenCode worktrees";
  }
  if (fallbackName === "worktree create" && isGenericMcpTitle) {
    const label = [rawObj?.name, rawObj?.branch, rawObj?.directory]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0);
    return label ? scrubSecrets(`Create worktree ${label.trim()}`).slice(0, 120) : "Create worktree";
  }
  if (fallbackName === "worktree remove" && isGenericMcpTitle) {
    const directory = typeof rawObj?.directory === "string" ? rawObj.directory.trim() : "";
    return directory ? scrubSecrets(`Remove worktree ${directory}`).slice(0, 120) : "Remove worktree";
  }
  if (fallbackName === "session move" && isGenericMcpTitle) {
    const directory = typeof rawObj?.directory === "string" ? rawObj.directory.trim() : "";
    return directory ? scrubSecrets(`Move session to ${directory}`).slice(0, 120) : "Move session";
  }
  if (fallbackName === "subagent" && isGenericMcpTitle) {
    const desc = typeof rawObj?.description === "string" ? rawObj.description.trim() : "";
    if (desc) return scrubSecrets(desc).slice(0, 120);
  }
  if (
    isCodeMode &&
    (!rawTitle || /^(?:code|execute|code_mode|mcp_code_execute|Code Mode)$/i.test(canonicalizePluginMcpToolName(rawTitle))) &&
    typeof rawObj?.code === "string"
  ) {
    const firstComment = /^\s*\/\/\s*(.+)$/.exec(rawObj.code.trimStart().split(/\r?\n/, 1)[0] ?? "")?.[1]?.trim();
    if (firstComment) return scrubSecrets(firstComment).slice(0, 120);
    const calls = [...rawObj.code.matchAll(/\btools(?:\.([A-Za-z0-9_]+)|\[["']([A-Za-z0-9_.-]+)["']\])/g)]
      .map((m) => m[1] ?? m[2])
      .filter((v, i, arr) => v && arr.indexOf(v) === i)
      .slice(0, 4);
    if (calls.length < 4 && /\bsearch\s*\(/.test(rawObj.code) && !calls.includes("search")) calls.push("search");
    if (calls.length > 0) return calls.join(" + ");
  }
  const rawName = typeof update.name === "string" ? update.name.trim() : "";
  const rawSummary = typeof rawObj?.toolSummary === "string" ? rawObj.toolSummary.trim() : "";
  const isGenericTitle =
    !rawTitle ||
    (rawName.length > 0 &&
      (rawTitle.toLowerCase() === rawName.toLowerCase() || rawTitle.toLowerCase() === `run ${rawName.toLowerCase()}`));
  if (rawSummary && isGenericTitle) return scrubSecrets(rawSummary).slice(0, 120);
  if (rawTitle) return scrubSecrets(rawTitle).slice(0, 120);
  if (rawSummary) return scrubSecrets(rawSummary).slice(0, 120);
  for (const key of ["CommandLine", "command", "TargetFile", "AbsolutePath", "path", "Query", "url"]) {
    const val = rawObj?.[key];
    if (typeof val === "string" && val.trim()) return scrubSecrets(val.trim()).slice(0, 120);
  }
  const firstLoc = Array.isArray(update.locations) ? (update.locations[0] as { path?: unknown } | undefined)?.path : undefined;
  return typeof firstLoc === "string" && firstLoc.trim() ? scrubSecrets(firstLoc.trim()).slice(0, 120) : fallbackName;
}

export function normalizeToolInput(raw: unknown, displayName?: string): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...obj };
  const summary = typeof obj.toolSummary === "string" ? obj.toolSummary.trim() : "";
  delete out.toolSummary;

  const moveFirst = (targetKey: string, sourceKeys: readonly string[]): void => {
    let chosen: unknown;
    for (const k of sourceKeys) {
      if (chosen === undefined && obj[k] !== undefined) chosen = obj[k];
      delete out[k];
    }
    if (out[targetKey] === undefined && chosen !== undefined) out[targetKey] = chosen;
  };

  switch (displayName) {
    case "shell": {
      moveFirst("command", ["CommandLine"]);
      moveFirst("workdir", ["Cwd"]);
      if (obj.IsDaemon === true && out.background === undefined) out.background = true;
      delete out.IsDaemon;
      delete out.WaitMsBeforeAsync;
      delete out.NotificationTimeoutSeconds;
      delete out.BypassSandbox;
      delete out.SafeToAutoRun;
      break;
    }
    case "read": {
      moveFirst("path", ["Path", "TargetFile", "AbsolutePath"]);
      moveFirst("offset", ["StartLine"]);
      if (out.limit === undefined && typeof obj.EndLine === "number" && Number.isFinite(obj.EndLine)) {
        out.limit = typeof obj.StartLine === "number" && Number.isFinite(obj.StartLine)
          ? Math.max(1, obj.EndLine - obj.StartLine + 1)
          : obj.EndLine;
      }
      delete out.EndLine;
      break;
    }
    case "grep": {
      moveFirst("pattern", ["Query"]);
      moveFirst("path", ["SearchPath", "Path"]);
      if (out.include === undefined) {
        if (typeof obj.Includes === "string" && obj.Includes.trim()) {
          out.include = obj.Includes.trim();
          delete out.Includes;
        } else if (Array.isArray(obj.Includes) && obj.Includes.length === 1 && typeof obj.Includes[0] === "string" && obj.Includes[0].trim()) {
          out.include = obj.Includes[0].trim();
          delete out.Includes;
        }
      }
      break;
    }
    case "glob": {
      moveFirst("pattern", ["Pattern"]);
      moveFirst("path", ["SearchDirectory", "DirectoryPath", "Path"]);
      break;
    }
    case "edit": {
      moveFirst("path", ["Path", "TargetFile", "AbsolutePath"]);
      moveFirst("oldString", ["Target", "TargetContent"]);
      moveFirst("newString", ["Replacement", "ReplacementContent"]);
      delete out.AllowMultiple;
      break;
    }
    case "write": {
      moveFirst("path", ["Path", "TargetFile", "AbsolutePath"]);
      moveFirst("content", ["Content", "CodeContent"]);
      delete out.Overwrite;
      delete out.EmptyFile;
      break;
    }
    case "webfetch": {
      moveFirst("url", ["Url"]);
      break;
    }
    case "websearch": {
      moveFirst("query", ["Query"]);
      break;
    }
    default: {
      moveFirst("command", ["CommandLine"]);
      moveFirst("path", ["Path", "TargetFile", "AbsolutePath"]);
      moveFirst("query", ["Query"]);
      moveFirst("url", ["Url"]);
      break;
    }
  }
  if (summary && out.description === undefined) out.description = summary;
  return out;
}

const TOOL_INPUT_TRUNCATE_SUFFIX = "...[truncated]";
export const DEFAULT_TOOL_INPUT_MAX_CHARS = 8_192;
export const TOOL_OUTPUT_MAX_CHARS = 65_536;

/** Caps terminal tool output and appends a visible truncation marker when it exceeds the cap. */
export function truncateToolOutput(text: string): string {
  if (text.length <= TOOL_OUTPUT_MAX_CHARS) return text;
  const suffix = `\n...[truncated by agy-client at ${TOOL_OUTPUT_MAX_CHARS} chars]`;
  return `${text.slice(0, TOOL_OUTPUT_MAX_CHARS - suffix.length)}${suffix}`;
}

/** Builds a concise Code Mode preference block for OpenCode session instructions. */
export function buildCodeModeInstructionBlock(
  proxiedNames: readonly string[],
  openCodeTools: readonly string[] = [],
): string {
  const base =
    "Prefer the `code` MCP server's `execute` tool for read-only workspace discovery (tools.glob, tools.grep), reading 2 or more files or filtering large files (tools.read), and web fetches (tools.webfetch).";
  const openCode =
    openCodeTools.length > 0
      ? ` Read-only OpenCode tools are available under \`tools.opencode\` (${openCodeTools.map((t) => `tools.opencode.${t}`).join(", ")}).`
      : "";
  const websearchRouting = openCodeTools.includes("websearch")
    ? " For web search, use tools.opencode.websearch inside execute for multi-query or search-then-fetch scripts, and native search_web for quick single lookups."
    : "";
  const proxied =
    proxiedNames.length > 0
      ? ` It also reaches proxied read-only OpenCode MCP servers (${proxiedNames.join(", ")}): call await search({ query?, server?, namespace?, tool?, includeSchema?, limit? }) then await tools.<server>.<tool>(args).`
      : "";
  return `${base}${openCode}${websearchRouting}${proxied} Combine independent read-only calls in one script with Promise.allSettled and return a compact JSON-serializable summary. Use native read for single small files and native shell for commands that need external binaries or modify files.`;
}

export function scrubUnknownValue(value: unknown, scrub: boolean): unknown {
  if (typeof value === "string") return scrub ? scrubSecrets(value) : value;
  if (Array.isArray(value)) return value.map((item) => scrubUnknownValue(item, scrub));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknownValue(v, scrub);
    }
    return out;
  }
  return value;
}

function truncateStringFields(value: unknown, perFieldCap: number): unknown {
  if (typeof value === "string") {
    return value.length > perFieldCap ? `${value.slice(0, Math.max(0, perFieldCap - TOOL_INPUT_TRUNCATE_SUFFIX.length))}${TOOL_INPUT_TRUNCATE_SUFFIX}` : value;
  }
  if (Array.isArray(value)) return value.map((item) => truncateStringFields(item, perFieldCap));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = truncateStringFields(v, perFieldCap);
    }
    return out;
  }
  return value;
}

function buildCappedPreviewJson(rawJson: string, maxChars: number): string {
  let previewLength = Math.max(0, Math.min(rawJson.length, maxChars - 32));
  let json = JSON.stringify({ truncated: true, preview: rawJson.slice(0, previewLength) });
  while (json.length > maxChars && previewLength > 0) {
    previewLength = Math.max(0, previewLength - Math.max(1, json.length - maxChars));
    json = JSON.stringify({ truncated: true, preview: rawJson.slice(0, previewLength) });
  }
  if (json.length <= maxChars) return json;
  const marker = JSON.stringify({ truncated: true });
  if (marker.length <= maxChars) return marker;
  return maxChars >= 2 ? "{}" : "";
}

export function serializeCappedToolInput(
  normalized: unknown,
  options?: { readonly scrub?: boolean; readonly maxChars?: number },
): string {
  const scrub = options?.scrub ?? true;
  const maxChars = Math.max(0, Math.trunc(options?.maxChars ?? DEFAULT_TOOL_INPUT_MAX_CHARS));
  const prepared = scrubUnknownValue(normalized ?? {}, scrub);
  const rawJson = JSON.stringify(prepared) ?? "{}";
  if (rawJson.length <= maxChars) return rawJson;

  for (const fieldCap of [Math.max(256, Math.floor(maxChars * 0.75)), 2_048, 1_024, 512, 256, 128]) {
    const shrunk = truncateStringFields(prepared, fieldCap);
    const json = JSON.stringify(shrunk) ?? "{}";
    if (json.length <= maxChars) return json;
  }

  return buildCappedPreviewJson(rawJson, maxChars);
}

function readExitCodeFromRecord(obj: Record<string, unknown>): number | undefined {
  const code = obj.exitCode ?? obj.exit_code;
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

function readExitCodeFromValue(value: unknown): number | undefined {
  if (typeof value === "string") {
    const t = value.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) return undefined;
    try {
      const parsed = JSON.parse(t);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return readExitCodeFromRecord(parsed as Record<string, unknown>);
      }
    } catch {}
    return undefined;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return readExitCodeFromRecord(value as Record<string, unknown>);
  }
  return undefined;
}

export function extractToolExitCode(update: AcpSessionUpdate, unwrapped?: unknown): number | undefined {
  const fromRawOutput = readExitCodeFromValue(update.rawOutput);
  if (fromRawOutput !== undefined) return fromRawOutput;
  if (Array.isArray(update.content)) {
    for (const block of update.content as any[]) {
      const text =
        block?.type === "text" && typeof block.text === "string"
          ? block.text
          : block?.content?.type === "text" && typeof block.content.text === "string"
            ? block.content.text
            : undefined;
      if (text !== undefined) {
        const fromBlock = readExitCodeFromValue(text);
        if (fromBlock !== undefined) return fromBlock;
      }
    }
  }
  if (typeof unwrapped === "string") {
    const m = /\[exit code:\s*(-?\d+)\]\s*$/.exec(unwrapped.trimEnd());
    if (m?.[1] !== undefined) {
      const parsed = Number(m[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function unwrapStructuredToolOutput(value: unknown): unknown {
  let obj: Record<string, unknown> | undefined;
  if (typeof value === "string") {
    const t = value.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) return value;
    try {
      const parsed = JSON.parse(t);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return value;
      obj = parsed as Record<string, unknown>;
    } catch {
      return value;
    }
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    obj = value as Record<string, unknown>;
  } else {
    return value;
  }
  const code = obj.exit_code ?? obj.exitCode;
  const exitSuffix = typeof code === "number" && Number.isFinite(code) && code !== 0 ? `\n[exit code: ${code}]` : "";
  if (typeof obj.output === "string") return `${obj.output.trimEnd()}${exitSuffix}`;
  if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
    const parts = [obj.stdout, obj.stderr].filter((s): s is string => typeof s === "string" && s.trimEnd().length > 0).map((s) => s.trimEnd());
    return `${parts.join("\n")}${exitSuffix}`;
  }
  return value;
}

export function extractToolContentText(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined) return unwrapStructuredToolOutput(update.rawOutput);
  if (Array.isArray(update.content)) {
    const texts = (update.content as any[]).map((block) => {
      if (block?.type === "text" && typeof block.text === "string") return block.text;
      if (block?.content?.type === "text" && typeof block.content.text === "string") return block.content.text;
      if (block?.type === "diff") {
        const file = block.path ? String(block.path) : "(file)";
        const diffLines = (txt: unknown, prefix: string) =>
          typeof txt === "string" ? txt.split(/\r?\n/).map((l) => `${prefix} ${l}`).join("\n") : "";
        return [`--- ${file}`, `+++ ${file}`, diffLines(block.oldText, "-"), diffLines(block.newText, "+")].filter(Boolean).join("\n");
      }
      return JSON.stringify(block);
    });
    if (texts.length === 1) return unwrapStructuredToolOutput(texts[0]);
    if (texts.length > 1) {
      return texts.map((t) => {
        const u = unwrapStructuredToolOutput(t);
        return typeof u === "string" ? u : JSON.stringify(u);
      }).join("\n");
    }
  }
  return { status: update.status ?? "completed", title: update.title };
}

import fs from "node:fs";
import path from "node:path";
import type { AcpPermissionRequestParams } from "./acp-client.js";
import { scrubSecrets } from "./binary.js";
import { isPathInsideRoot, isSensitiveResource } from "./security.mjs";
import { resolvePermissionDirectory } from "./session-permissions.js";

export interface EditPermissionFileDiff {
  readonly file: string;
  readonly patch: string;
  readonly status: "added" | "modified" | "deleted";
  readonly additions: number;
  readonly deletions: number;
}

export interface EditPermissionDiffResult {
  readonly diff: string;
  readonly files: readonly EditPermissionFileDiff[];
}

export interface BuildEditPermissionDiffOptions {
  readonly toolCall?: AcpPermissionRequestParams["toolCall"];
  readonly effectiveName: string;
  readonly effectiveInput: unknown;
  readonly cwd: string;
  readonly resources?: readonly string[];
}

const MAX_DIFF_FILE_BYTES = 512 * 1024;
const MAX_DIFF_PATCH_CHARS = 128 * 1024;
const MAX_MYERS_LINES = 8_000;
const MAX_MYERS_D = 1_500;
const CONTEXT_LINES = 3;

interface SplitLines {
  readonly lines: readonly string[];
  readonly hasTrailingNewline: boolean;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function splitLines(text: string): SplitLines {
  const normalized = normalizeNewlines(text);
  if (normalized.length === 0) return { lines: [], hasTrailingNewline: true };
  if (normalized.endsWith("\n")) {
    return { lines: normalized.slice(0, -1).split("\n"), hasTrailingNewline: true };
  }
  return { lines: normalized.split("\n"), hasTrailingNewline: false };
}

type DiffOpKind = "equal" | "delete" | "insert";
interface DiffOp {
  readonly kind: DiffOpKind;
  readonly line: string;
  readonly oldLine: number;
  readonly newLine: number;
  readonly noNewline?: boolean;
}

/** Computes a Myers shortest edit script for two line slices, falling back to a replace block if too large. */
function diffLineSlices(a: readonly string[], b: readonly string[]): ReadonlyArray<{ readonly kind: DiffOpKind; readonly aIdx: number; readonly bIdx: number }> {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map((_, j) => ({ kind: "insert" as const, aIdx: 0, bIdx: j }));
  if (m === 0) return a.map((_, i) => ({ kind: "delete" as const, aIdx: i, bIdx: 0 }));

  const fallback = () => [
    ...a.map((_, i) => ({ kind: "delete" as const, aIdx: i, bIdx: 0 })),
    ...b.map((_, j) => ({ kind: "insert" as const, aIdx: n, bIdx: j })),
  ];

  if (n + m > MAX_MYERS_LINES) return fallback();

  const maxD = Math.min(n + m, MAX_MYERS_D);
  const offset = maxD;
  let v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) return fallback();

  const reversed: Array<{ readonly kind: DiffOpKind; readonly aIdx: number; readonly bIdx: number }> = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const prev = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && prev[k - 1 + offset] < prev[k + 1 + offset]) ? k + 1 : k - 1;
    const prevX = prev[prevK + offset];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      reversed.push({ kind: "equal", aIdx: x, bIdx: y });
    }
    if (x === prevX) {
      y -= 1;
      reversed.push({ kind: "insert", aIdx: x, bIdx: y });
    } else {
      x -= 1;
      reversed.push({ kind: "delete", aIdx: x, bIdx: y });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    reversed.push({ kind: "equal", aIdx: x, bIdx: y });
  }
  while (x > 0) {
    x -= 1;
    reversed.push({ kind: "delete", aIdx: x, bIdx: 0 });
  }
  while (y > 0) {
    y -= 1;
    reversed.push({ kind: "insert", aIdx: 0, bIdx: y });
  }
  reversed.reverse();
  return reversed;
}

function capPatchText(patch: string): string {
  if (patch.length <= MAX_DIFF_PATCH_CHARS) return patch;
  const suffix = "\n... [diff truncated]\n";
  const cut = patch.lastIndexOf("\n", MAX_DIFF_PATCH_CHARS - suffix.length);
  const head = cut > 0 ? patch.slice(0, cut) : patch.slice(0, MAX_DIFF_PATCH_CHARS - suffix.length);
  return `${head}${suffix}`;
}

/** Generates a standard unified diff string compatible with OpenCode's TUI edit permission dialog. */
export function buildUnifiedPatch(
  fileLabel: string,
  before: string,
  after: string,
  status?: "added" | "modified" | "deleted",
): EditPermissionFileDiff | undefined {
  const safeFile = scrubSecrets(fileLabel.trim() || "(file)");
  const normBefore = normalizeNewlines(before);
  const normAfter = normalizeNewlines(after);
  const resolvedStatus: "added" | "modified" | "deleted" =
    status ?? (normBefore.length === 0 ? "added" : normAfter.length === 0 ? "deleted" : "modified");

  if (normBefore === normAfter) {
    if (resolvedStatus !== "added" || normBefore.length > 0) return undefined;
    const header = `Index: ${safeFile}\n${"=".repeat(67)}\n--- ${safeFile}\n+++ ${safeFile}\n`;
    return { file: safeFile, patch: header, status: "added", additions: 0, deletions: 0 };
  }

  const a = splitLines(normBefore);
  const b = splitLines(normAfter);
  const header = `Index: ${safeFile}\n${"=".repeat(67)}\n--- ${safeFile}\n+++ ${safeFile}\n`;

  if (a.lines.length === 0 || b.lines.length === 0) {
    const isAdd = a.lines.length === 0;
    const target = isAdd ? b : a;
    const prefix = isAdd ? "+" : "-";
    const count = target.lines.length;
    const range = isAdd ? `@@ -0,0 +1,${count} @@` : `@@ -1,${count} +0,0 @@`;
    const body = target.lines.map((line) => `${prefix}${line}`).join("\n");
    const noNl = target.hasTrailingNewline ? "" : "\n\\ No newline at end of file";
    const patch = capPatchText(scrubSecrets(`${header}${range}\n${body}${noNl}\n`));
    return {
      file: safeFile,
      patch,
      status: resolvedStatus,
      additions: isAdd ? count : 0,
      deletions: isAdd ? 0 : count,
    };
  }

  let prefixLen = 0;
  const minLen = Math.min(a.lines.length, b.lines.length);
  while (prefixLen < minLen && a.lines[prefixLen] === b.lines[prefixLen]) prefixLen += 1;

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    a.lines[a.lines.length - 1 - suffixLen] === b.lines[b.lines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  // If the only difference on the final line is its trailing newline, keep it inside the diff core.
  if (a.hasTrailingNewline !== b.hasTrailingNewline && suffixLen > 0) {
    suffixLen -= 1;
  } else if (a.hasTrailingNewline !== b.hasTrailingNewline && prefixLen === a.lines.length && prefixLen === b.lines.length) {
    prefixLen -= 1;
  }

  const aMid = a.lines.slice(prefixLen, a.lines.length - suffixLen);
  const bMid = b.lines.slice(prefixLen, b.lines.length - suffixLen);
  const midOps = diffLineSlices(aMid, bMid);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    ops.push({ kind: "equal", line: a.lines[i], oldLine: i + 1, newLine: i + 1 });
  }
  for (const op of midOps) {
    if (op.kind === "equal") {
      const oldIdx = prefixLen + op.aIdx;
      const newIdx = prefixLen + op.bIdx;
      ops.push({ kind: "equal", line: a.lines[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
    } else if (op.kind === "delete") {
      const oldIdx = prefixLen + op.aIdx;
      const isLastOld = oldIdx === a.lines.length - 1;
      ops.push({
        kind: "delete",
        line: a.lines[oldIdx],
        oldLine: oldIdx + 1,
        newLine: prefixLen + op.bIdx + 1,
        ...(isLastOld && !a.hasTrailingNewline ? { noNewline: true } : {}),
      });
    } else {
      const newIdx = prefixLen + op.bIdx;
      const isLastNew = newIdx === b.lines.length - 1;
      ops.push({
        kind: "insert",
        line: b.lines[newIdx],
        oldLine: prefixLen + op.aIdx + 1,
        newLine: newIdx + 1,
        ...(isLastNew && !b.hasTrailingNewline ? { noNewline: true } : {}),
      });
    }
  }
  for (let i = 0; i < suffixLen; i += 1) {
    const oldIdx = a.lines.length - suffixLen + i;
    const newIdx = b.lines.length - suffixLen + i;
    const isLast = i === suffixLen - 1;
    ops.push({
      kind: "equal",
      line: a.lines[oldIdx],
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
      ...(isLast && !a.hasTrailingNewline && !b.hasTrailingNewline ? { noNewline: true } : {}),
    });
  }

  const changedIndices: number[] = [];
  let additions = 0;
  let deletions = 0;
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].kind === "insert") {
      additions += 1;
      changedIndices.push(i);
    } else if (ops[i].kind === "delete") {
      deletions += 1;
      changedIndices.push(i);
    }
  }
  if (changedIndices.length === 0) return undefined;

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const renderedHunks: string[] = [];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld = 0;
    let firstNew = 0;
    const lines: string[] = [];

    for (const op of slice) {
      if (op.kind === "equal") {
        if (firstOld === 0) firstOld = op.oldLine;
        if (firstNew === 0) firstNew = op.newLine;
        oldCount += 1;
        newCount += 1;
        lines.push(` ${op.line}`);
      } else if (op.kind === "delete") {
        if (firstOld === 0) firstOld = op.oldLine;
        oldCount += 1;
        lines.push(`-${op.line}`);
      } else {
        if (firstNew === 0) firstNew = op.newLine;
        newCount += 1;
        lines.push(`+${op.line}`);
      }
      if (op.noNewline) lines.push("\\ No newline at end of file");
    }

    const oldStart = oldCount === 0 ? Math.max(0, slice[0].oldLine - 1) : firstOld;
    const newStart = newCount === 0 ? Math.max(0, slice[0].newLine - 1) : firstNew;
    renderedHunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${lines.join("\n")}`);
  }

  const patch = capPatchText(scrubSecrets(`${header}${renderedHunks.join("\n")}\n`));
  return { file: safeFile, patch, status: resolvedStatus, additions, deletions };
}

function formatDisplayPath(rawPath: string, absPath: string, cwd: string): string {
  const root = path.resolve(cwd);
  if (isPathInsideRoot(root, absPath)) {
    const rel = path.relative(root, absPath).replaceAll("\\", "/");
    if (rel && !rel.startsWith("..")) return rel;
  }
  return rawPath.replaceAll("\\", "/");
}

function pickString(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

interface TextEditSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function findLineWindowBounds(text: string, startLine?: number, endLine?: number): { readonly start: number; readonly end: number } | undefined {
  if (startLine === undefined && endLine === undefined) return { start: 0, end: text.length };
  const lineStarts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  const totalLines = lineStarts.length;
  const sLine = startLine !== undefined && Number.isFinite(startLine) ? Math.max(1, Math.trunc(startLine)) : 1;
  const eLine = endLine !== undefined && Number.isFinite(endLine) ? Math.min(totalLines, Math.trunc(endLine)) : totalLines;
  if (sLine > totalLines || eLine < sLine) return undefined;
  const start = lineStarts[sLine - 1];
  const end = eLine < totalLines ? lineStarts[eLine] : text.length;
  return { start, end };
}

function collectOccurrences(
  text: string,
  target: string,
  replacement: string,
  options?: { readonly allowMultiple?: boolean; readonly startLine?: number; readonly endLine?: number },
): TextEditSpan[] | undefined {
  if (target.length === 0) return undefined;
  const bounds = findLineWindowBounds(text, options?.startLine, options?.endLine);
  if (!bounds) return undefined;
  const windowText = text.slice(bounds.start, bounds.end);
  const spans: TextEditSpan[] = [];
  let cursor = 0;
  while (cursor <= windowText.length) {
    const idx = windowText.indexOf(target, cursor);
    if (idx === -1) break;
    spans.push({ start: bounds.start + idx, end: bounds.start + idx + target.length, replacement });
    if (options?.allowMultiple === false) break;
    cursor = idx + target.length;
  }
  return spans.length > 0 ? spans : undefined;
}

function applyNonOverlappingSpans(text: string, spans: readonly TextEditSpan[]): string | undefined {
  if (spans.length === 0) return undefined;
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].start < sorted[i - 1].end) return undefined;
  }
  let out = "";
  let pos = 0;
  for (const span of sorted) {
    out += text.slice(pos, span.start) + span.replacement;
    pos = span.end;
  }
  out += text.slice(pos);
  return out;
}

function simulateEdit(
  before: string,
  exists: boolean,
  toolName: string,
  rawKind: string,
  inputObj: Record<string, unknown> | undefined,
): { readonly after: string; readonly status: "added" | "modified" | "deleted" } | undefined {
  const lowerTool = toolName.trim().toLowerCase();

  if (rawKind === "delete" || lowerTool === "delete_file" || lowerTool === "remove_file") {
    return exists ? { after: "", status: "deleted" } : undefined;
  }
  if (!inputObj) return undefined;

  const normBefore = normalizeNewlines(before);

  // edit_file with Edits: Array<{ Target, Replacement }>
  if (Array.isArray(inputObj.Edits) && inputObj.Edits.length > 0) {
    if (!exists) return undefined;
    const allSpans: TextEditSpan[] = [];
    for (const entry of inputObj.Edits) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.Target !== "string" || typeof rec.Replacement !== "string") return undefined;
      const spans = collectOccurrences(normBefore, normalizeNewlines(rec.Target), normalizeNewlines(rec.Replacement), { allowMultiple: true });
      if (!spans) return undefined;
      allSpans.push(...spans);
    }
    const after = applyNonOverlappingSpans(normBefore, allSpans);
    return after !== undefined ? { after, status: "modified" } : undefined;
  }

  // multi_replace_file_content with ReplacementChunks
  if (Array.isArray(inputObj.ReplacementChunks) && inputObj.ReplacementChunks.length > 0) {
    if (!exists) return undefined;
    const allSpans: TextEditSpan[] = [];
    for (const entry of inputObj.ReplacementChunks) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
      const rec = entry as Record<string, unknown>;
      const target = typeof rec.TargetContent === "string" ? rec.TargetContent : typeof rec.Target === "string" ? rec.Target : undefined;
      const replacement = typeof rec.ReplacementContent === "string" ? rec.ReplacementContent : typeof rec.Replacement === "string" ? rec.Replacement : undefined;
      if (target === undefined || replacement === undefined) return undefined;
      const spans = collectOccurrences(normBefore, normalizeNewlines(target), normalizeNewlines(replacement), {
        allowMultiple: rec.AllowMultiple === true,
        startLine: typeof rec.StartLine === "number" ? rec.StartLine : undefined,
        endLine: typeof rec.EndLine === "number" ? rec.EndLine : undefined,
      });
      if (!spans) return undefined;
      allSpans.push(...spans);
    }
    const after = applyNonOverlappingSpans(normBefore, allSpans);
    return after !== undefined ? { after, status: "modified" } : undefined;
  }

  // Single replacement: edit_file (Target/Replacement), replace_file_content (TargetContent/ReplacementContent), or generic oldString/newString
  const target =
    typeof inputObj.Target === "string"
      ? inputObj.Target
      : typeof inputObj.TargetContent === "string"
        ? inputObj.TargetContent
        : typeof inputObj.oldString === "string"
          ? inputObj.oldString
          : typeof inputObj.old_string === "string"
            ? inputObj.old_string
            : undefined;
  const replacement =
    typeof inputObj.Replacement === "string"
      ? inputObj.Replacement
      : typeof inputObj.ReplacementContent === "string"
        ? inputObj.ReplacementContent
        : typeof inputObj.newString === "string"
          ? inputObj.newString
          : typeof inputObj.new_string === "string"
            ? inputObj.new_string
            : undefined;
  if (target !== undefined && replacement !== undefined) {
    if (!exists && target.length > 0) return undefined;
    if (target.length === 0) return { after: normalizeNewlines(replacement), status: exists ? "modified" : "added" };
    // Antigravity's edit_file replaces all occurrences of Target; replace_file_content defaults to single unless AllowMultiple is set.
    const defaultMultiple = typeof inputObj.Target === "string";
    const allowMultiple =
      typeof inputObj.AllowMultiple === "boolean"
        ? inputObj.AllowMultiple
        : typeof inputObj.replaceAll === "boolean"
          ? inputObj.replaceAll
          : typeof inputObj.replace_all === "boolean"
            ? inputObj.replace_all
            : defaultMultiple;
    const spans = collectOccurrences(normBefore, normalizeNewlines(target), normalizeNewlines(replacement), {
      allowMultiple,
      startLine: typeof inputObj.StartLine === "number" ? inputObj.StartLine : undefined,
      endLine: typeof inputObj.EndLine === "number" ? inputObj.EndLine : undefined,
    });
    if (!spans) return undefined;
    const after = applyNonOverlappingSpans(normBefore, spans);
    return after !== undefined ? { after, status: "modified" } : undefined;
  }

  // Full file write / append: write_file / write_to_file / write
  const content =
    typeof inputObj.Content === "string"
      ? inputObj.Content
      : typeof inputObj.CodeContent === "string"
        ? inputObj.CodeContent
        : typeof inputObj.content === "string"
          ? inputObj.content
          : undefined;
  if (content !== undefined) {
    const normContent = normalizeNewlines(content);
    const after = inputObj.Append === true ? `${normBefore}${normContent}` : normContent;
    return { after, status: exists ? "modified" : "added" };
  }

  return undefined;
}

function readExistingTextFile(absPath: string): { readonly exists: boolean; readonly text: string } | undefined {
  if (isSensitiveResource(absPath)) return undefined;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { exists: false, text: "" };
    return undefined;
  }
  if (!stat.isFile() || stat.size > MAX_DIFF_FILE_BYTES) return undefined;
  let buf: Buffer;
  try {
    buf = fs.readFileSync(absPath);
  } catch {
    return undefined;
  }
  if (buf.includes(0)) return undefined;
  const text = buf.toString("utf8");
  return { exists: true, text: text.startsWith("\uFEFF") ? text.slice(1) : text };
}

function extractAcpContentDiffs(toolCall: AcpPermissionRequestParams["toolCall"], cwd: string, resources?: readonly string[]): EditPermissionFileDiff[] {
  const content = toolCall?.content;
  if (!Array.isArray(content) || content.length === 0) return [];
  const diffs: EditPermissionFileDiff[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const rec = block as Record<string, unknown>;
    if (rec.type !== "diff") continue;
    const newText = typeof rec.newText === "string" ? rec.newText : undefined;
    const oldText = typeof rec.oldText === "string" ? rec.oldText : rec.oldText === null || rec.oldText === undefined ? "" : undefined;
    if (newText === undefined || oldText === undefined) continue;
    const rawPath = (typeof rec.path === "string" && rec.path.trim()) || resources?.[0] || "(file)";
    const absPath = rawPath !== "(file)" ? resolvePermissionDirectory(rawPath, cwd) : rawPath;
    const label = rawPath !== "(file)" ? formatDisplayPath(rawPath, absPath, cwd) : rawPath;
    const status: "added" | "modified" | "deleted" =
      rec.oldText === null || rec.oldText === undefined ? "added" : newText.length === 0 && oldText.length > 0 ? "deleted" : "modified";
    const built = buildUnifiedPatch(label, oldText, newText, status);
    if (built) diffs.push(built);
  }
  return diffs;
}

/** Computes OpenCode-compatible `metadata.diff` and `metadata.files` entries for an ACP `edit` permission prompt. */
export function buildEditPermissionDiff(options: BuildEditPermissionDiffOptions): EditPermissionDiffResult | undefined {
  const fromContent = extractAcpContentDiffs(options.toolCall, options.cwd, options.resources);
  if (fromContent.length > 0) {
    return { diff: fromContent[0].patch, files: fromContent };
  }

  const inputObj =
    options.effectiveInput && typeof options.effectiveInput === "object" && !Array.isArray(options.effectiveInput)
      ? (options.effectiveInput as Record<string, unknown>)
      : undefined;
  const firstLocation = Array.isArray(options.toolCall?.locations)
    ? options.toolCall?.locations.find((loc) => typeof loc?.path === "string" && loc.path.trim())?.path?.trim()
    : undefined;
  const rawPath =
    pickString(inputObj, ["Path", "TargetFile", "AbsolutePath", "path", "filePath", "filepath"]) ??
    firstLocation ??
    options.resources?.find((r) => typeof r === "string" && r.trim());
  if (!rawPath) return undefined;

  const absPath = resolvePermissionDirectory(rawPath, options.cwd);
  const existing = readExistingTextFile(absPath);
  if (!existing) return undefined;

  const rawKind = String(options.toolCall?.kind ?? "").toLowerCase();
  const simulated = simulateEdit(existing.text, existing.exists, options.effectiveName, rawKind, inputObj);
  if (!simulated) return undefined;

  const label = formatDisplayPath(rawPath, absPath, options.cwd);
  const built = buildUnifiedPatch(label, existing.text, simulated.after, simulated.status);
  if (!built) return undefined;
  return { diff: built.patch, files: [built] };
}

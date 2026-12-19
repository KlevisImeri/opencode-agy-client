import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildEditPermissionDiff, buildUnifiedPatch } from "../src/edit-diff.js";
import { AgySessionBridge } from "../src/session-bridge.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-edit-diff-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("buildUnifiedPatch", () => {
  test("produces unified diff with context lines and hunk counts", () => {
    const before = "line1\nline2\nline3\nline4\nline5\n";
    const after = "line1\nline2\nchanged3\nline4\nline5\n";
    const res = buildUnifiedPatch("src/demo.ts", before, after);
    expect(res).toBeDefined();
    expect(res?.file).toBe("src/demo.ts");
    expect(res?.status).toBe("modified");
    expect(res?.additions).toBe(1);
    expect(res?.deletions).toBe(1);
    expect(res?.patch).toContain("--- src/demo.ts\n+++ src/demo.ts\n");
    expect(res?.patch).toContain("@@ -1,5 +1,5 @@\n line1\n line2\n-line3\n+changed3\n line4\n line5\n");
  });

  test("splits distant edits into separate hunks", () => {
    const beforeLines = Array.from({ length: 20 }, (_, i) => `l${i + 1}`);
    const afterLines = [...beforeLines];
    afterLines[1] = "l2_new";
    afterLines[18] = "l19_new";
    const res = buildUnifiedPatch("big.txt", `${beforeLines.join("\n")}\n`, `${afterLines.join("\n")}\n`);
    expect(res).toBeDefined();
    expect(res?.additions).toBe(2);
    expect(res?.deletions).toBe(2);
    expect(res?.patch.match(/@@ /g)?.length).toBe(2);
  });

  test("handles new file addition and full deletion", () => {
    const added = buildUnifiedPatch("new.c", "", "int main(void) {\n  return 0;\n}\n", "added");
    expect(added).toBeDefined();
    expect(added?.status).toBe("added");
    expect(added?.additions).toBe(3);
    expect(added?.deletions).toBe(0);
    expect(added?.patch).toContain("@@ -0,0 +1,3 @@\n+int main(void) {\n+  return 0;\n+}\n");

    const deleted = buildUnifiedPatch("old.c", "a\nb\n", "", "deleted");
    expect(deleted).toBeDefined();
    expect(deleted?.status).toBe("deleted");
    expect(deleted?.additions).toBe(0);
    expect(deleted?.deletions).toBe(2);
    expect(deleted?.patch).toContain("@@ -1,2 +0,0 @@\n-a\n-b\n");
  });

  test("marks missing trailing newline and scrubs secrets", () => {
    const res = buildUnifiedPatch("cfg.txt", "token=plain", "token=ghp_1234567890abcdef");
    expect(res).toBeDefined();
    expect(res?.patch).toContain("\\ No newline at end of file");
    expect(res?.patch).not.toContain("ghp_1234567890abcdef");
    expect(res?.patch).toContain("[REDACTED]");
  });
});

describe("buildEditPermissionDiff", () => {
  test("prefers ACP toolCall.content diff blocks when present", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "main.c");
    await fs.writeFile(file, "original on disk\n");

    const result = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "edit_file",
      effectiveInput: { Path: file, Target: "original on disk", Replacement: "ignored" },
      toolCall: {
        kind: "edit",
        name: "edit_file",
        content: [{ type: "diff", path: file, oldText: "from acp\n", newText: "updated acp\n" }],
      },
    });
    expect(result).toBeDefined();
    expect(result?.files[0]?.file).toBe("main.c");
    expect(result?.diff).toContain("-from acp\n+updated acp\n");
  });

  test("computes diff for edit_file single target and Edits array", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "remove", "main.c");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "#include <stdio.h>\n\nint main(void) {\n  puts(\"hi\");\n  return 0;\n}\n");

    const single = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "edit_file",
      effectiveInput: { Path: file, Target: 'puts("hi");', Replacement: 'puts("hello");' },
      toolCall: { kind: "edit", name: "edit_file", locations: [{ path: file }] },
    });
    expect(single).toBeDefined();
    expect(single?.files[0]?.file).toBe("remove/main.c");
    expect(single?.diff).toContain('-  puts("hi");\n+  puts("hello");');

    const multi = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "edit_file",
      effectiveInput: {
        Path: file,
        Edits: [
          { Target: 'puts("hi");', Replacement: 'puts("bye");' },
          { Target: "return 0;", Replacement: "return 1;" },
        ],
      },
      toolCall: { kind: "edit", name: "edit_file" },
    });
    expect(multi).toBeDefined();
    expect(multi?.files[0]?.additions).toBe(2);
    expect(multi?.files[0]?.deletions).toBe(2);
    expect(multi?.diff).toContain('-  puts("hi");\n-  return 0;\n+  puts("bye");\n+  return 1;');
  });

  test("computes diff for write_file create, overwrite, and append", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "notes.txt");

    const created = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "write_file",
      effectiveInput: { Path: file, Content: "first line\n" },
      toolCall: { kind: "edit", name: "write_file" },
    });
    expect(created?.files[0]?.status).toBe("added");
    expect(created?.diff).toContain("@@ -0,0 +1,1 @@\n+first line\n");

    await fs.writeFile(file, "first line\n");
    const appended = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "write_file",
      effectiveInput: { Path: file, Content: "second line\n", Append: true },
      toolCall: { kind: "edit", name: "write_file" },
    });
    expect(appended?.files[0]?.status).toBe("modified");
    expect(appended?.diff).toContain(" first line\n+second line\n");

    const overwritten = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "write_file",
      effectiveInput: { Path: file, Content: "replaced\n", Overwrite: true },
      toolCall: { kind: "edit", name: "write_file" },
    });
    expect(overwritten?.diff).toContain("-first line\n+replaced\n");
  });

  test("computes diff for replace_file_content line window and multi_replace_file_content", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "repeat.txt");
    await fs.writeFile(file, "dup\nkeep\ndup\n");

    const ranged = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "replace_file_content",
      effectiveInput: { TargetFile: file, TargetContent: "dup", ReplacementContent: "three", StartLine: 3, EndLine: 3 },
      toolCall: { kind: "edit", name: "replace_file_content" },
    });
    expect(ranged?.diff).toContain(" dup\n keep\n-dup\n+three\n");

    const chunks = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "multi_replace_file_content",
      effectiveInput: {
        TargetFile: file,
        ReplacementChunks: [
          { TargetContent: "dup", ReplacementContent: "one", StartLine: 1, EndLine: 1 },
          { TargetContent: "dup", ReplacementContent: "three", StartLine: 3, EndLine: 3 },
        ],
      },
      toolCall: { kind: "edit", name: "multi_replace_file_content" },
    });
    expect(chunks?.diff).toContain("-dup\n+one\n keep\n-dup\n+three\n");
  });

  test("refuses reading sensitive files and skips binary files from disk", async () => {
    const dir = await makeTempDir();
    const envFile = path.join(dir, ".env");
    await fs.writeFile(envFile, "API_KEY=supersecret\n");
    const envDiff = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "edit_file",
      effectiveInput: { Path: envFile, Target: "supersecret", Replacement: "next" },
      toolCall: { kind: "edit", name: "edit_file" },
    });
    expect(envDiff).toBeUndefined();

    const binFile = path.join(dir, "blob.bin");
    await fs.writeFile(binFile, Buffer.from([0x41, 0x00, 0x42]));
    const binDiff = buildEditPermissionDiff({
      cwd: dir,
      effectiveName: "write_file",
      effectiveInput: { Path: binFile, Content: "text" },
      toolCall: { kind: "edit", name: "write_file" },
    });
    expect(binDiff).toBeUndefined();
  });
});

describe("AgySessionBridge.handlePermissionRequest edit diff metadata", () => {
  test("attaches metadata.diff and metadata.files for edit permissions and omits them for shell", async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, "remove", "main.c");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "int main(void) {\n  return 0;\n}\n");

    const asserted: any[] = [];
    const store = new Map<string, unknown>();
    const bridge = new AgySessionBridge(
      {
        location: { directory: dir, project: { id: "proj_diff" } },
        storage: {
          get: async (k: string) => store.get(k),
          set: async (k: string, v: unknown) => { store.set(k, v); },
          delete: async (k: string) => { store.delete(k); },
          list: async () => [...store.keys()],
        },
        permission: {
          assert: async (req: any) => { asserted.push(req); },
        },
        provider: { reload: async () => {} },
        session: { get: async () => ({ data: { id: "ses_diff" } }) },
      } as any,
      dir,
      { disableHandover: true, codeMode: { enabled: false }, skills: false, worktrees: false },
    );

    try {
      const s = (bridge as any).getOrCreateSession("ses_diff");
      s.cwd = dir;
      s.agent = "build";

      const opts = [
        { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
        { optionId: "reject_once", kind: "reject_once", name: "Reject" },
      ];

      const editOutcome = await (bridge as any).handlePermissionRequest(s, {
        sessionId: "acp-diff",
        options: opts,
        toolCall: {
          toolCallId: "ed-1",
          kind: "edit",
          name: "edit_file",
          title: "Edit remove/main.c",
          locations: [{ path: file }],
          rawInput: { Path: file, Target: "return 0;", Replacement: "return 42;" },
        },
      });
      expect(editOutcome).toEqual({ outcome: "selected", optionId: "allow_once" });
      const editReq = asserted.at(-1);
      expect(editReq.action).toBe("edit");
      expect(editReq.metadata.diff).toContain("-  return 0;\n+  return 42;");
      expect(editReq.metadata.files).toEqual([
        expect.objectContaining({
          file: "remove/main.c",
          status: "modified",
          additions: 1,
          deletions: 1,
          patch: editReq.metadata.diff,
        }),
      ]);

      await (bridge as any).handlePermissionRequest(s, {
        sessionId: "acp-diff",
        options: opts,
        toolCall: {
          toolCallId: "sh-1",
          kind: "execute",
          name: "run_command",
          rawInput: { CommandLine: "git status" },
        },
      });
      const shellReq = asserted.at(-1);
      expect(shellReq.action).toBe("shell");
      expect(shellReq.metadata.diff).toBeUndefined();
      expect(shellReq.metadata.files).toBeUndefined();
    } finally {
      await bridge.disposeAll({ allowHandover: false });
    }
  });
});

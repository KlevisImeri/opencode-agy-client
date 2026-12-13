import os from "node:os";
import path from "node:path";
import { scrubSecrets } from "./binary.js";
import { isPathInsideRoot, isSensitiveRelativePath, isSensitiveResource } from "./security.mjs";
import {
  WORKTREE_TOOL_CREATE,
  WORKTREE_TOOL_LIST,
  WORKTREE_TOOL_REMOVE,
  WORKTREE_TOOL_SESSION_MOVE,
} from "./worktree-bridge.js";

const PLUGIN_MCP_HASH_SUFFIX_RE =
  /^((?:mcp_)?(?:code|opencode[-_]code[-_]mode|opencode[-_]skill|opencode[-_]worktree|opencode[-_]subagent|opencode[-_]delegate))_[0-9a-f]{8}(?=$|[_:/])/i;

/** Strips Antigravity's `_<8-hex>` disambiguation suffix from plugin-owned MCP server/tool names. */
export function canonicalizePluginMcpToolName(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.replace(PLUGIN_MCP_HASH_SUFFIX_RE, "$1") : "";
}

export const isCodeModeToolName = (name: string): boolean =>
  /^(?:(?:mcp_)?code_execute|(?:mcp_)?opencode[-_]code[-_]mode(?:[_-]execute)?|(?:antigravity\.)?opencode[_-]execute)$/i.test(
    canonicalizePluginMcpToolName(name),
  );

export type WorktreeToolKind = "list" | "create" | "remove" | "session_move";

/** Resolves the `opencode-worktree` tool behind an ACP or MCP tool name. */
export function resolveWorktreeToolKind(name: string): WorktreeToolKind | undefined {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith(`_${WORKTREE_TOOL_SESSION_MOVE}`)) return "session_move";
  if (lower.endsWith(`_${WORKTREE_TOOL_LIST}`)) return "list";
  if (lower.endsWith(`_${WORKTREE_TOOL_CREATE}`)) return "create";
  if (lower.endsWith(`_${WORKTREE_TOOL_REMOVE}`)) return "remove";
  return undefined;
}

/** Resolves a permission resource path against a session directory, expanding `~`. */
export function resolvePermissionDirectory(raw: string, cwd: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return path.join(os.homedir(), raw.slice(2));
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
}

const SHELL_COMMAND_ARITY: Readonly<Record<string, number>> = {
  // 3-token command prefixes (mirrors OpenCode BashArity)
  "npm run": 3,
  "pnpm run": 3,
  "yarn run": 3,
  "bun run": 3,
  "docker compose": 3,
  "podman compose": 3,
  "git worktree": 3,
  "git stash": 3,
  "git submodule": 3,
  "git remote": 3,
  "cargo nextest": 3,
  "go tool": 3,
  "uv pip": 3,
  "uv tool": 3,
  "gh pr": 3,
  "gh issue": 3,
  "gh run": 3,
  "gh workflow": 3,
  "gh repo": 3,
  "gh release": 3,
  "kubectl config": 3,
  "terraform state": 3,
  "terraform workspace": 3,
  "aws s3": 3,
  "gcloud config": 3,
  // 2-token command prefixes
  git: 2,
  npm: 2,
  pnpm: 2,
  yarn: 2,
  bun: 2,
  cargo: 2,
  rustup: 2,
  go: 2,
  deno: 2,
  uv: 2,
  pip: 2,
  pip3: 2,
  poetry: 2,
  pdm: 2,
  rye: 2,
  conda: 2,
  docker: 2,
  podman: 2,
  kubectl: 2,
  helm: 2,
  gh: 2,
  glab: 2,
  dotnet: 2,
  terraform: 2,
  tofu: 2,
  aws: 2,
  gcloud: 2,
  az: 2,
  fly: 2,
  flyctl: 2,
  wrangler: 2,
  supabase: 2,
  vercel: 2,
  prisma: 2,
  nx: 2,
  turbo: 2,
  brew: 2,
  winget: 2,
  scoop: 2,
  choco: 2,
  composer: 2,
  bundle: 2,
  mix: 2,
  swift: 2,
  gradle: 2,
  mvn: 2,
  opencode: 2,
  tear: 2,
};

const UNSAFE_SHELL_SAVE_COMMANDS = new Set([
  // Shells, command wrappers, privilege escalators, arbitrary exec
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "ash",
  "cmd", "powershell", "pwsh", "wsl",
  "env", "sudo", "su", "doas", "runas", "exec", "eval", "source",
  "xargs", "nohup", "timeout", "watch", "time", "nice", "ionice", "chroot", "strace", "ltrace",
  // Direct script interpreters and arbitrary remote-package runners
  "node", "python", "python3", "py", "ruby", "perl", "php", "lua", "awk", "gawk", "sed",
  "npx", "pnpx", "bunx", "uvx", "pipx", "agy", "antigravity",
  // Destructive, permission-mutating, archive-exec, process/system-admin commands
  "rm", "rmdir", "rd", "del", "erase", "mv", "move", "dd", "mkfs", "fdisk", "parted",
  "mount", "umount", "chmod", "chown", "chgrp", "icacls", "takeown", "attrib",
  "kill", "pkill", "killall", "taskkill", "shutdown", "reboot", "halt", "poweroff",
  "reg", "regedit", "setx", "net", "netsh", "sc", "schtasks", "crontab", "at",
  "systemctl", "service", "launchctl", "diskpart", "format", "cipher",
  "find", "tar", "zip", "unzip", "7z",
  // PowerShell destructive / arbitrary-exec / network cmdlets & aliases
  "remove-item", "ri", "move-item", "mi", "invoke-expression", "iex",
  "invoke-command", "icm", "invoke-webrequest", "iwr", "invoke-restmethod", "irm",
  "start-process", "saps", "stop-process", "spps", "set-content", "clear-content", "clc",
  "set-executionpolicy", "new-service", "remove-service",
  // Network / remote execution / credential tooling
  "curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "netcat",
  "telnet", "ftp", "socat", "openssl", "gpg", "ssh-keygen", "ssh-add",
]);

const UNSAFE_SHELL_SAVE_SUBCOMMANDS = new Set([
  "git push", "git reset", "git clean", "git config", "git rm",
  "git filter-branch", "git filter-repo",
  "git worktree remove", "git worktree prune",
  "git remote add", "git remote set-url", "git remote remove",
  "npm exec", "npm publish", "npm unpublish", "npm login", "npm adduser", "npm token", "npm config",
  "pnpm dlx", "pnpm exec", "pnpm publish", "pnpm config",
  "yarn dlx", "yarn exec", "yarn publish", "yarn config",
  "bun x", "bun exec", "bun eval", "bun publish",
  "deno eval", "deno run",
  "uv run", "uv tool run",
  "docker run", "docker exec", "docker rm", "docker rmi", "docker system", "docker login", "docker push",
  "podman run", "podman exec", "podman rm", "podman rmi", "podman system", "podman login", "podman push",
  "kubectl exec", "kubectl delete", "kubectl apply", "kubectl edit", "kubectl patch", "kubectl cp", "kubectl auth",
  "terraform apply", "terraform destroy", "tofu apply", "tofu destroy",
  "gh auth", "gh secret", "gh api", "gh repo delete",
  "cargo publish", "cargo login",
]);

const SHELL_COMMAND_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;
const SHELL_SUBCOMMAND_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SHELL_DANGEROUS_FLAG_RE =
  /^(?:--exec(?:=|$)|--upload-pack(?:=|$)|--receive-pack(?:=|$)|--pre(?:=|$)|--checkpoint-action(?:=|$)|--config(?:=|$))/i;
export const PARENT_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const WIN_ENV_EXPANSION_RE = /%[A-Za-z_][A-Za-z0-9_]+%/;
const UNIX_ABS_ROOT_RE = /^\/(?:etc|tmp|var|usr|home|root|proc|sys|opt|dev|users|library|system)(?:\/|$)/i;

export function isUnsafeWorkspacePath(rawPath: string, resolvedSessionCwd: string): boolean {
  const resolved = resolvePermissionDirectory(rawPath, resolvedSessionCwd);
  if (!isPathInsideRoot(resolvedSessionCwd, resolved)) return true;
  const rel = path.relative(resolvedSessionCwd, resolved);
  return Boolean(rel) && isSensitiveRelativePath(rel, { blockGitDir: true });
}

function isExternalOrUnsafeShellPathToken(raw: string, cwd?: string): boolean {
  const cleaned = raw.replace(/^["']+|[",;']+$/g, "");
  if (!cleaned) return false;
  if (PARENT_TRAVERSAL_RE.test(cleaned)) return true;
  if (cleaned === "~" || cleaned.startsWith("~/") || cleaned.startsWith("~\\")) return true;
  if (/^\\\\/.test(cleaned)) return true;
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(cleaned);
  const isPosixAbs =
    cleaned.startsWith("/") &&
    (process.platform !== "win32" || cleaned.indexOf("/", 1) !== -1 || UNIX_ABS_ROOT_RE.test(cleaned));
  if (isWinDrive || isPosixAbs) {
    if (!cwd) return true;
    const resolvedRoot = path.resolve(cwd);
    const resolvedCandidate = isWinDrive ? path.win32.resolve(cleaned) : path.resolve(cleaned);
    if (!isPathInsideRoot(resolvedRoot, resolvedCandidate)) return true;
    const rel = path.relative(resolvedRoot, resolvedCandidate);
    return Boolean(rel) && isSensitiveRelativePath(rel, { blockGitDir: true });
  }
  return isSensitiveResource(cleaned);
}

/**
 * Derives an OpenCode `save` command-prefix pattern (e.g. `"git status *"`, `"npm run typecheck *"`)
 * for a single, clean ACP `shell` command.
 *
 * Returns `undefined` (failing closed to exact-command saving) for compound, piped, chained,
 * redirected, multiline, or unquoted-expansion commands, sensitive/external paths, or unsafe/ambiguous
 * executables and subcommands.
 */
export function deriveSafeShellSavePattern(command: string, cwd?: string): string | undefined {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4096) return undefined;
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(trimmed)) return undefined;
  if (scrubSecrets(trimmed) !== trimmed) return undefined;

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | undefined;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "`") return undefined;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
          continue;
        }
      }
      if (ch === "$" && /[({A-Za-z_@*#!?$0-9-]/.test(trimmed[i + 1] ?? "")) return undefined;
      if (ch === '"') quote = undefined;
      else current += ch;
      continue;
    }
    if (/[;&|<>(){}$]/.test(ch)) return undefined;
    if (ch === "#" && !inToken) return undefined;
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote !== undefined) return undefined;
  if (inToken) tokens.push(current);
  if (tokens.length === 0) return undefined;
  if (WIN_ENV_EXPANSION_RE.test(trimmed)) return undefined;

  for (const token of tokens) {
    if (SHELL_DANGEROUS_FLAG_RE.test(token)) return undefined;
    if (isExternalOrUnsafeShellPathToken(token, cwd)) return undefined;
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0 && eqIdx < token.length - 1) {
      if (isExternalOrUnsafeShellPathToken(token.slice(eqIdx + 1), cwd)) return undefined;
    }
  }

  const cmd0 = tokens[0];
  if (!SHELL_COMMAND_NAME_RE.test(cmd0)) return undefined;
  const cmd0Key = cmd0.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "");
  if (UNSAFE_SHELL_SAVE_COMMANDS.has(cmd0Key)) return undefined;
  // Versioned interpreter binaries (`python3.12`, `node20`, `ruby3.2`, `perl5`, `php8.3`) run the same unsafely.
  const cmd0Base = cmd0Key.replace(/\d+(?:\.\d+)*$/, "");
  if (cmd0Base && cmd0Base !== cmd0Key && UNSAFE_SHELL_SAVE_COMMANDS.has(cmd0Base)) return undefined;

  const lowerTokens = [cmd0Key, ...tokens.slice(1).map((t) => t.toLowerCase())];
  let arity = 1;
  for (let keyLen = Math.min(2, lowerTokens.length); keyLen >= 1; keyLen -= 1) {
    const key = lowerTokens.slice(0, keyLen).join(" ");
    const configured = SHELL_COMMAND_ARITY[key];
    if (configured !== undefined) {
      arity = configured;
      break;
    }
  }

  if (tokens.length < arity) return undefined;
  for (let i = 1; i < arity; i += 1) {
    if (!SHELL_SUBCOMMAND_TOKEN_RE.test(tokens[i])) return undefined;
  }

  for (let len = 2; len <= Math.min(3, tokens.length); len += 1) {
    const subKey = lowerTokens.slice(0, len).join(" ");
    if (UNSAFE_SHELL_SAVE_SUBCOMMANDS.has(subKey)) return undefined;
  }

  const prefix = tokens.slice(0, arity).join(" ");
  if (!prefix || /[*?[\]]/.test(prefix)) return undefined;
  return `${prefix} *`;
}

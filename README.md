# opencode-agy-client

[![npm version](https://img.shields.io/npm/v/opencode-agy-client?style=flat-square)](https://www.npmjs.com/package/opencode-agy-client) [![npm downloads](https://img.shields.io/npm/dm/opencode-agy-client?style=flat-square&label=downloads%2Fmonth)](https://www.npmjs.com/package/opencode-agy-client) [![CI](https://img.shields.io/github/actions/workflow/status/bukanpeneliti/opencode-agy-client/ci.yml?branch=main&style=flat-square&label=CI%20Linux%2FmacOS%2FWindows)](https://github.com/bukanpeneliti/opencode-agy-client/actions/workflows/ci.yml) ![OpenCode tested](https://img.shields.io/badge/OpenCode-v2.6.4%20tested-2563eb?style=flat-square)
<a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-works-with-g-dark-20.svg"><img alt="Works with OpenCode" src="https://opencode.ai/brand/badges/opencode-works-with-g-light-20.svg" height="20"></picture></a> <a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-built-with-g-dark-20.svg"><img alt="Built with OpenCode" src="https://opencode.ai/brand/badges/opencode-built-with-g-light-20.svg" height="20"></picture></a>

Use Antigravity models inside OpenCode with your existing Antigravity CLI (`agy`) login. `opencode-agy-client` runs as a strict thin client over the unmodified `agy acp` binary with zero OAuth token extraction, adding native OpenCode permissions, live quota and pace indicators in TUI and OpenCode Desktop (Rune), restart-safe sessions, Code Mode, skills, Git worktrees, and subagents.

https://github.com/user-attachments/assets/4162771d-cf2d-4357-8552-4fd60dd96833

<details>
<summary>GIF preview (for viewers without inline video)</summary>

![Antigravity Client in OpenCode Desktop (Rune): composer quota pill, live quota popover, and in-place refresh](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/demo.gif)

</details>

### Included

- **Antigravity models and attachments**: Use `agy-client/*` models with reasoning effort levels, live tool progress, and image, PDF, audio, video, and file attachments.
- **Smooth sessions and recovery**: Send follow-up messages mid-turn without losing your session, recover automatically after reloads or restarts, use `/compact` and `/fork`, switch models mid-conversation, and run multiple sessions at once.
- **Code Mode**: Gives Antigravity a fast, read-only sandbox to search files, fetch web pages, inspect your OpenCode workspace, and query allowed MCP servers, including long background runs.
- **OpenCode subagents**: Lets Antigravity delegate work to your OpenCode subagents in the background (with follow-ups and cancellation), and lets other OpenCode agents call Antigravity models as subagents.
- **OpenCode skills and Git worktrees**: Gives Antigravity access to your session's OpenCode skills and Git worktree management.
- **Desktop (Rune) and TUI UI, permissions, and quota protection**: Adds an **Antigravity** Settings page, live quota indicators, model-picker quota badges, alerts, automatic update checks, OpenCode permission prompts, and automatic rate-limit pauses.

## Requirements

- **Antigravity CLI (`agy`)**: Version `1.5.1+`, signed in and on `PATH` (or set `AGY_BIN`). Use `1.5.22+` for JSON quota output (`1.5.31+` for server effort defaults and eager built-in bridges; `1.6.0+` for MCP tool annotations and default effort probing).
- **OpenCode**: Use the latest OpenCode v2 release for the best experience (`v2.6.4+` recommended for full TUI and OpenCode Desktop (Rune) support). Pin version `0.8.0` if you need the legacy Electron Desktop GUI.
- **Node.js `24+` or Bun `1.4+`**: Required on `PATH` (or via `OPENCODE_AGY_CLIENT_NODE_BIN`) for Code Mode. When an older Node.js version is earlier on `PATH`, the plugin automatically checks for a compatible Node.js `24+` or Bun `1.4+` executable; if none is available, Code Mode disables cleanly and `/agy-status` displays exact fix steps. Turn off **Code Mode** in Antigravity Settings to skip this requirement.
- **Platform**: Automated test and model suites run in GitHub Actions across Linux, macOS, and Windows. End-to-end live `agy` CLI testing is verified on Windows; macOS and Linux runtime paths follow standard POSIX conventions and welcome bug reports via `/agy-status verbose`.

## Quick start

1. Install Antigravity CLI, run `agy` once, and complete sign-in.
2. Add the plugin to OpenCode:

```sh
# Latest from npm (recommended)
opencode plugin add opencode-agy-client

# Or pin a specific release (npm or GitHub)
opencode plugin add opencode-agy-client@0.10.0
opencode plugin add github:bukanpeneliti/opencode-agy-client#0.10.0
```

3. Start OpenCode, run `/connect` (or `opencode auth login agy-client`), and connect **Antigravity Client (ACP)**.
4. Select an `agy-client/*` model.
5. Run `/agy-status` (or `/agy-status verbose` for binary and bridge paths) and confirm the status shows connected and the model catalog lists available models.

![Antigravity Client (ACP) models in OpenCode Settings](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/models.png)

<details>
<summary>Copy-paste prompt: let your OpenCode agent install and verify the plugin</summary>

```text
Install and verify opencode-agy-client for me.

1. Check prerequisites: confirm agy is installed, signed in, version 1.5.1 or later, and on PATH.
2. Report the exact version, or stop and show me the error if a check fails.
3. Ask whether I want the npm or GitHub install route, then run `opencode plugin add` for that route.
4. Restart OpenCode if required, run /connect (or `opencode auth login agy-client`), connect Antigravity Client (ACP), and select Google login (personal, via agy) or another auth method, then select an agy-client/* model and run /agy-status verbose.
5. Show me the agy binary path, auth source, and model catalog lines from /agy-status verbose so I can confirm all three show connected with no alerts.
6. For optional bridges, ask me which MCP servers to allow.
7. Open Antigravity Settings in OpenCode TUI or OpenCode Desktop (Rune) and set the Code Mode MCP servers and MCP forwarding allowlists with my answers. Leave out example server names from documentation.
8. Report anything unchanged that still needs my decision, and confirm when I can open normal sessions with an agy-client/* model.
```

</details>

## Authentication

Run `/connect` (or `opencode auth login agy-client`) and choose one of four methods:

- `Google login (personal, via agy)` (`oauth-personal`)
- `Google login (Enterprise / Workspace, via agy)` (`oauth-business`)
- `Gemini API key` (`gemini-api-key`, stored in OpenCode's credential store)
- `Vertex AI / Agent Platform (ADC)` (`agent-platform`)

Without an OpenCode connection, the plugin uses your saved **Fallback sign-in method** setting, `ANTIGRAVITY_ACP_AUTH_METHOD`, or your cached `agy` login.

To avoid personal-account enforcement risk, choose `Gemini API key` or `Vertex AI / Agent Platform (ADC)`. Read the [Terms notice](#terms-notice) before using `Google login (personal, via agy)`.

## Commands

Local commands (also available in the OpenCode TUI and Desktop (Rune) command palettes):

- `/agy-status` (or `/agy-status verbose`): Shows plugin and `agy` CLI versions, auth source, active sessions, model catalog, cached quota, bridge status, and session state. Add `verbose` (`--verbose` or `-v`) for binary paths, worker paths, quota bridge URL, and permission diagnostics.
- `/agy-quota`: Shows your current Antigravity quota from `agy usage`.
- `/agy-refresh`: Refreshes the current session's Antigravity connection while keeping your OpenCode chat history.

Forwarded Antigravity workflow commands (require an `agy-client/*` model): `/agy-goal`, `/plan`, `/grill-me`, `/browser`, `/schedule`, `/teamwork`, `/learn`, `/boost`, `/swarm`.

## Configuration

A minimal install needs no manual config. Manage runtime settings in **Antigravity Settings**:

- **OpenCode Desktop (Rune)**: Open **Settings → Antigravity**.
- **OpenCode TUI**: Open the command palette and run **Antigravity: Settings**.

How changes take effect:

- **Immediate**: UI toggles, automatic update checks, and local quota bridge settings apply right away.
- **Next session or `/agy-refresh`**: Bridge toggles, MCP allow/deny lists, and fallback authentication apply to new sessions automatically; run `/agy-refresh` to update an open session.

If an older install still has a plugin `options` block in `opencode.jsonc`, the plugin imports those values once on startup and ignores the block afterward. Remove the old block after your first startup.

For local checkout setup, raw setting keys, and environment-variable overrides, see [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md).

### Code Mode and MCP servers

Code Mode runs batched read-only scripts in an isolated sandbox and returns compact results to Antigravity so it can explore large projects in fewer turns:

![Code Mode execute call expanded in OpenCode Web showing batched tools.glob and tools.read with JSON output](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/code-mode.gif)

- **Workspace and web lookup**: Reads files, searches code, lists matching files, and fetches web pages in a single read-only batch.
- **OpenCode project access**: Lets Antigravity inspect your available OpenCode models, Git status, worktrees, skills, agents, and web search (when enabled and allowed), and discover read-only tools across allowed MCP servers.
- **Fast isolated background runs**: Supports long-running scripts in the background (up to 15 minutes) with automatic completion notices and cancellation, while running every script in a fresh isolated process that strips secrets automatically.

Two allowlists in **Antigravity Settings** control which OpenCode MCP servers Antigravity can reach (both are empty by default):

- **Code Mode MCP servers** (under **Code Mode MCP Access** in Desktop): Exposes local, remote, and OAuth OpenCode MCP servers inside the read-only Code Mode sandbox. Tools that modify files or state are filtered out automatically.
- **MCP forwarding**: Passes OpenCode MCP servers directly into Antigravity's built-in tool loop. OAuth and identity-authenticated remote MCP servers are excluded.

Use the exact MCP server names from your OpenCode config. Leave out servers already configured in `agy` (`agy mcp list`) to avoid duplicate server processes and extra prompt tokens.

<details>
<summary>Copy-paste prompt: let your agent configure MCP bridges</summary>

Paste this prompt to your OpenCode agent and review its proposed settings before approving:

```text
Set up the optional bridges for opencode-agy-client in my opencode config.

1. Read my existing opencode config and list my OpenCode MCP server
   names. Also run `agy mcp list` and `agy plugin list` so you can
   flag any servers already loaded by agy.
2. Ask me which OpenCode servers to allow for Code Mode and which to
   forward to Antigravity, skipping servers already provided by agy.
   Wait for my answers.
3. Open Antigravity Settings in OpenCode TUI or OpenCode Desktop (Rune) and apply my answers
   under Code Mode MCP servers and MCP forwarding. Leave out example
   server names from documentation.
4. Run /agy-status verbose and show me the agy binary path, auth source, and bridge status lines.
```

</details>

### Subagents

- **From Antigravity to OpenCode**: Works automatically at depth 1 whenever you have eligible OpenCode subagents configured with non-`agy-client` or non-Orchestrator `agy-client/*` models. Antigravity Orchestrator models cannot invoke or run as OpenCode subagents, and built-in `explore` and `general` stay callable even when configured with non-Orchestrator `agy-client/*` models.
- **How delegated tasks run**: Subagents run in the background, accept follow-up instructions or cancellation, keep long-running background shell jobs tracked across reloads, and automatically block file edits on read-only subagents such as `explore`.

![Antigravity delegating a task to the OpenCode @explore subagent on a non-agy-client model](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/subagents.gif)

- **From OpenCode to Antigravity**: Any non-`agy` OpenCode primary agent can call a configured `agy-client/*` subagent through the `subagent` tool or an `@agent` mention. List valid model slugs with `agy models` and add an entry under `agents` in `opencode.jsonc` (or as `.opencode/agents/<name>.md`):

```jsonc
{
  "agents": {
    "agy-reader": {
      "description": "Read-only repository analysis through Antigravity",
      "mode": "subagent",
      "model": "agy-client/<model-slug>"
    }
  }
}
```

You can also configure `explore`, `general`, or custom subagents with non-Orchestrator `agy-client/*` models; child Antigravity sessions omit nested subagents and worktrees to keep delegation at depth 1. Avoid running the `orchestrator` agent on Antigravity Orchestrator models because OpenCode subagents are disabled on those models.

### OpenCode skills

Your session's OpenCode skills are exposed automatically and appear as standard `Skill` tool calls in OpenCode. Manual-only skills stay hidden until you ask for them and require permission to load. Turn off **OpenCode skills** in Antigravity Settings to disable this bridge.

![Antigravity loading an OpenCode skill via opencode-skill in OpenCode Web](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/skills.gif)

### Git worktrees

Antigravity can list, create, safely remove (with your permission), and switch your session between OpenCode Git worktrees. Turn off **Git worktrees** in Antigravity Settings to disable this bridge.

### Desktop (Rune) and TUI

- **OpenCode Desktop (Rune)**: Loads automatically with no separate install step, adding an always-on **Settings → Antigravity** page, a live composer quota pill (with pace details, tooltips, and one-click **Refresh quota**), model-picker quota badges, a titlebar update indicator, alert notifications, command-palette actions, and per-server isolation when connected to multiple OpenCode servers.

![Antigravity composer quota pill and popover in OpenCode Desktop (Rune)](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/rune-desktop.png)

- **OpenCode TUI**: Adds command-palette actions, an interactive **Antigravity: Settings** dialog (searchable pickers, MCP allowlists, and `ctrl+r` reset), themed `/agy-status` and `/agy-quota` dialogs, a footer quota badge, a sidebar quota and alert panel, and automatic daily update checks.

![Antigravity Settings dialog in OpenCode TUI](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/tui.png)

### Reliability, permissions, and quota protection

- **Mid-turn follow-ups and automatic recovery**: Send a follow-up message while Antigravity is working and it adjusts at the next safe pause without dropping your session or showing a false error. Active tasks and background subagent jobs resume automatically after plugin reloads or server restarts, while manually stopped turns stay stopped.
- **Compaction, forking, and model switching**: Use `/compact` and `/fork` directly, switch between Antigravity and other providers inside the same conversation without losing context, and run multiple Antigravity sessions at the same time.
- **Permissions and rate-limit protection**: File edits, shell commands, web fetches, skills, worktrees, subagents, and interactive questions all go through OpenCode's normal permission prompts. When you hit a quota or rate limit, the plugin pauses retries until the reset window to avoid retry loops, and alerts you to sign-in errors or duplicate Antigravity accounts.

## Reference

<details>
<summary>Settings reference</summary>

| Setting | Default | Description |
| --- | --- | --- |
| **Fallback sign-in method** | cached login | Fallback auth method when no OpenCode connection is set: `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`. |
| **Code Mode** | on | Enables the read-only Code Mode sandbox. |
| **Code Mode: Allowed MCP servers** | none | OpenCode MCP servers exposed read-only inside Code Mode. |
| **Code Mode: Denied MCP servers** | none | OpenCode MCP servers excluded from Code Mode proxying. |
| **MCP forwarding** | on | Enables forwarding of allowlisted OpenCode MCP servers to Antigravity sessions. |
| **MCP forwarding: Allowed servers** | none | OpenCode MCP servers passed directly to Antigravity's built-in tool loop. |
| **MCP forwarding: Denied servers** | none | OpenCode MCP servers excluded from ACP forwarding. |
| **OpenCode skills** | on | Exposes OpenCode skills to Antigravity. |
| **Git worktrees** | on | Exposes OpenCode Git worktree tools to Antigravity. |
| **TUI command palette** | on | Shows Antigravity command-palette commands in the TUI. |
| **TUI quota badge** | Auto | Footer quota badge mode: Auto (hides when `opencode-quota` is active), On, or Off. |
| **TUI sidebar quota panel** | on | Shows the sidebar quota and alert panel in the TUI. |
| **Desktop command palette** | on | Shows Antigravity command-palette commands in OpenCode Desktop (Rune). |
| **Desktop quota pill** | on | Shows the composer quota pill in OpenCode Desktop (Rune). |
| **Automatic update checks** | on | Runs 24-hour background update checks in OpenCode TUI and OpenCode Desktop (Rune). |
| **Quota bridge** | on | Serves the local HTTP quota bridge on `127.0.0.1` at `/quota`. |
| **Quota bridge port** | `0` (Auto) | Fixed port (`1` to `65535`) or `0` for an automatic OS-assigned port. Falls back to an automatic port on collision. |
| **Quota bridge token** | generated | HTTP Bearer token (at least 32 characters) for the quota bridge. Raw values are masked after saving. |

</details>

<details>
<summary>Environment variables</summary>

| Variable | Description |
| --- | --- |
| `AGY_BIN` | Explicit path to the compiled `agy` executable (takes precedence over `PATH`). |
| `ANTIGRAVITY_ACP_AUTH_METHOD` | Fallback auth method override (the saved fallback sign-in setting takes precedence). |
| `OPENCODE_AGY_CLIENT_NODE_BIN` | Path to a Node.js `24+` or Bun `1.4+` executable for Code Mode workers. |
| `OPENCODE_AGY_QUOTA_BRIDGE_PORT` | Quota bridge port on localhost (`127.0.0.1`), from `1` to `65535`. Overrides the saved **Quota bridge port** setting and locks that field read-only. |
| `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` | Access token (HTTP Bearer) for the quota bridge. Overrides saved UI settings and locks the token input read-only. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `http_proxy`, `https_proxy`, `no_proxy`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` | Forwarded to Code Mode workers when set. |

</details>

<details>
<summary>External quota integration (@slkiser/opencode-quota)</summary>

If you use `@slkiser/opencode-quota` alongside or in place of the built-in quota indicators:

1. Pin a fixed port (`47921`) under **Antigravity Settings → Quota bridge port**, or set `OPENCODE_AGY_QUOTA_BRIDGE_PORT=47921` in the OpenCode server environment.
2. Add a `providers.custom` entry in `opencode-quota/settings.jsonc`:

```jsonc
{
  "providers": {
    "custom": [
      {
        "id": "antigravity",
        "providerId": "agy-client",
        "label": "Antigravity",
        "mode": "remote-api",
        "format": "quota-v1",
        "url": "http://127.0.0.1:47921/quota",
        "apiKeyEnv": "OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
        "minIntervalMs": 60000
      }
    ]
  }
}
```

See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md#quota-bridge-security-and-runtime-notes) for token precedence and standalone CLI notes.

</details>

<details>
<summary>Troubleshooting</summary>

- **`agy` missing or invalid `AGY_BIN`**: Install Antigravity CLI, sign in with `agy`, and add the executable to `PATH` (or set `AGY_BIN` to the executable path).
- **Windows wrapper script only (`.cmd`, `.bat`, `.ps1`)**: Install the compiled `agy.exe` on `PATH` or point `AGY_BIN` directly to `agy.exe`.
- **`agy` version too old**: Upgrade `agy` to `1.5.1+` for ACP or `1.5.22+` for JSON quota output.
- **Unknown authentication method warning**: Use `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`.
- **Code Mode runtime missing or outdated**: Put Node.js `24+` or Bun `1.4+` on `PATH`, set `OPENCODE_AGY_CLIENT_NODE_BIN`, or turn off **Code Mode** in Antigravity Settings. Run `/agy-status` to see the detected version and remediation hint.
- **Quota port collision (`(auto port fallback)` in `/agy-status verbose`)**: Change **Quota bridge port** in Antigravity Settings or `OPENCODE_AGY_QUOTA_BRIDGE_PORT` to an unused loopback port.
- **Subagent model access errors**: Configure an eligible model (a non-Orchestrator `agy-client/*` model or another provider model included in your OpenCode provider plan).
- **Claude models capped at 432k context in OpenCode 2.6+**: OpenCode's built-in `opencode.provider.claude-context-caps` plugin caps 1M-context Claude models at `432,000` tokens (auto-compacting near `367k`) to reduce long-context quota burn. Opt out by adding `"-opencode.provider.claude-context-caps"` to `plugins` or setting `limit.context` per model in `opencode.json`.

</details>

## FAQ

- **How does this differ from OAuth-token proxy wrappers?** `opencode-agy-client` spawns the unmodified official `agy acp --stdio` binary and leaves Antigravity's agent loop, built-in tools, and credentials untouched. It never extracts, copies, or replays OAuth tokens outside `agy`. See [Terms notice](#terms-notice).
- **Does it work on macOS and Linux?** The automated unit and model test suites run on Linux, macOS, and Windows in CI, and binary resolution handles standard Homebrew, `~/.local/bin`, and `~/.bun/bin` paths. End-to-end live testing against the `agy` binary currently runs on Windows; open a bug report with `/agy-status verbose` if you hit a macOS or Linux quirk.
- **Does it work with `@slkiser/opencode-quota`?** Yes. The TUI footer quota badge defaults to `Auto` and hides automatically when `opencode-quota` is active, and the built-in local quota bridge exposes a `quota-v1` endpoint for `opencode-quota` (`External quota integration` above).
- **What happens if I only have Node.js 22 LTS installed?** Core Antigravity chat, models, skills, worktrees, and subagents work normally. Code Mode checks runtime versions automatically, skips Node.js `< 24` to use Bun `1.4+` if available, or disables Code Mode cleanly with a setup hint in `/agy-status`.

## Advanced documentation

See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md) for local checkout setup, Rune Desktop packaging, settings keys and reconciliation, permissions mapping, Plugin Remote Procedure Call (RPC) (`opencode-agy-client/rpc`), TUI and Desktop (Rune) internals, session and bridge internals, and quota bridge security notes.

## Terms notice

`opencode-agy-client` is a direct ACP client: it spawns the unmodified `agy acp --stdio` binary, keeps Antigravity's default agent, built-in tools, permissions, and agent loop intact, and adds optional capabilities only through standard ACP `mcpServers`. Each user signs in with an individual Antigravity account through `agy`. Credentials stay inside the `agy` runtime, and sharing or pooling Antigravity account access across users is prohibited. Read the [Antigravity Terms](https://antigravity.google/terms) (Section 6 of the Terms of Service (ToS)) and [FAQ](https://antigravity.google/docs/faq) for the full policy.

**Personal-login enforcement notice:** Google's automated enforcement can still suspend personal Antigravity accounts due to false positives or policy lag, and Google's appeal process grants only one reinstatement per account. If you use a personal login (`oauth-personal`), avoid running high-concurrency sessions, automated spawn/kill test loops, or other third-party Antigravity bridges or proxies on the same account. To avoid personal-account suspension risk, authenticate with a `Gemini API key` (`gemini-api-key`) or `Vertex AI / Agent Platform (ADC)` (`agent-platform`).

## Update and uninstall

- **Update**: Run `opencode plugin update`.
- **Pin a version**: Specify an exact version in your OpenCode config (for example, `opencode-agy-client@0.10.0`).
- **Disable**: Prefix the plugin entry in `plugins` with `-`.

## License

MIT. See [LICENSE](LICENSE).

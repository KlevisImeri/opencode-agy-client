# opencode-agy-client

[![npm version](https://img.shields.io/npm/v/opencode-agy-client?style=flat-square)](https://www.npmjs.com/package/opencode-agy-client) [![npm downloads](https://img.shields.io/npm/dm/opencode-agy-client?style=flat-square&label=downloads%2Fmonth)](https://www.npmjs.com/package/opencode-agy-client) ![Windows tested](https://img.shields.io/badge/Windows-tested-2ea44f?style=flat-square) ![OpenCode tested](https://img.shields.io/badge/OpenCode-v2.5.1%20tested-2563eb?style=flat-square)

Run Antigravity models inside OpenCode through the unmodified Antigravity CLI (`agy acp`). This plugin registers the `agy-client` provider and streams Antigravity's built-in tools, permissions, and compaction into OpenCode over the Agent Client Protocol (ACP).

![Antigravity Client in OpenCode Web: selecting a model, streaming Code Mode tools, and checking /agy-quota](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/demo.gif)

### Included

- **Code Mode**: Gives `agy` a sandboxed read-only `execute` tool for workspace files (`read`, `glob`, `grep`), web fetches (`webfetch` and read-only `fetch`), and OpenCode tools (`models`, `model_default`, `worktree_list`, `vcs`, `references`, `skills`, `agents`, and `websearch` when enabled). Proxies no external Model Context Protocol (MCP) servers until you add them to `codeMode.mcpAllow` (allowlisted local, remote, and OAuth servers are reached through OpenCode's registered read-only tools).
- **OpenCode subagents**: Lets `agy` delegate tasks to your configured non-`agy-client` OpenCode subagents automatically (omitted on Antigravity Orchestrator models).
- **OpenCode skills and worktrees**: Exposes your session's OpenCode skills (`load`, `list`, including explicit permission-gated loading of `autoinvoke: false` skills) and project worktree tools (`worktree_list`, `worktree_create`, `worktree_remove`, `session_move`).
- **TUI commands, settings dialog, quota badge, and sidebar panel**: Adds Antigravity actions and an interactive `Antigravity: Settings` dialog to the command palette, shows a clickable footer quota and alert indicator (automatically hidden if `opencode-quota` is installed), and adds a reactive `sidebar.content` quota and alert panel while an `agy-client/*` model is active.
- **Desktop GUI (`./gui-experimental`)**: Adds the `Antigravity` Settings page to OpenCode Desktop, command-palette actions with scrollable status/quota dialogs, and a clickable composer quota/alert pill with per-bucket rows in OpenCode Desktop (Electron).
- **Rune Desktop GUI (`src/rune/`)**: Adds the `Antigravity` Settings page, a composer quota and alert pill with per-bucket rows, status and quota dialogs, and six command-palette actions to OpenCode Rune. Rune support ships alongside the Electron Desktop entry during the transition.

## Requirements

- **Antigravity CLI (`agy`)**: Version `1.5.1+` signed in and on `PATH` (or set `AGY_BIN`). Use `1.5.22+` for JSON quota output.
- **OpenCode**: `v2.5.1+` (tested on `v2.5.1`).
- **Node.js `24+` or Bun `1.4+`**: Required on `PATH` for Code Mode workers (skip by turning off the **Code Mode bridge** toggle in Antigravity Settings).
- **Platform**: Windows is tested. Code paths for macOS and Linux exist and remain untested.

## Quick start

1. Install Antigravity CLI, run `agy` once, and complete sign-in.
2. Add the plugin to OpenCode:

```sh
# npm
opencode plugin add opencode-agy-client@0.8.0

# or GitHub
opencode plugin add github:bukanpeneliti/opencode-agy-client#0.8.0
```

3. Start OpenCode, run `/connect` (or `opencode auth login agy-client`), and connect **Antigravity Client (ACP)**.
4. Select an `agy-client/*` model.
5. Run `/agy-status` (or `/agy-status verbose` for binary and bridge paths) and confirm the status shows connected and the model catalog lists available models.

![Antigravity Client (ACP) models in OpenCode Settings](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/models.png)

To load from a local checkout, add `{ "package": "./plugins/opencode-agy-client" }` to `"plugins"` in `opencode.jsonc`.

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
7. Open Antigravity Settings in the TUI, Desktop, or Rune and set the Code Mode MCP Access and ACP MCP Forwarding allowlists with my answers. Leave out example server names from documentation.
8. Report anything unchanged that still needs my decision, and confirm when I can open normal sessions with an agy-client/* model.
```

</details>

## OpenCode Rune Desktop

Rune discovers plugins from its own plugins folder. Install or link this checkout with the Rune installer:

```sh
# copy src/rune/ into <rune-data>/plugins/opencode-agy-client
npm run install:rune

# link the working tree so edits apply on reload
npm run install:rune -- --link

# other channels or a custom folder
node scripts/install-rune-plugin.mjs --channel stable
npm run install:rune -- --target <dir>

# preview or remove
npm run install:rune -- --dry-run
npm run install:rune -- --uninstall
```

The installer uses `--target`, then `RUNE_DIRS_ROOT`, then the platform Rune data directory for `--channel dev` (default), `stable`, `beta`, or `debug`. To try the plugin without installing it, pass `--plugin-dir <path>/src/rune` to Rune. Electron Desktop (`./gui-experimental`) keeps working in parallel.

## Authentication

Run `/connect` (or `opencode auth login agy-client`) and pick one of four methods:

- `Google login (personal, via agy)` (`oauth-personal`)
- `Google login (Enterprise / Workspace, via agy)` (`oauth-business`)
- `Gemini API key` (`gemini-api-key`, stored in OpenCode's credential store)
- `Vertex AI / Agent Platform (ADC)` (`agent-platform`)

Without an OpenCode connection, the plugin falls back to the saved **Fallback authentication method** setting, `ANTIGRAVITY_ACP_AUTH_METHOD`, or your cached `agy` login.

For zero personal-account enforcement risk, choose `Gemini API key` or `Vertex AI / Agent Platform (ADC)`. See [Terms notice](#terms-notice) before using `Google login (personal, via agy)`.

## Commands

Local commands (also available in the TUI command palette when `./tui` is enabled):

- `/agy-status` (or `/agy-status verbose`): Shows plugin and `agy` CLI versions, auth source, live sessions/turns, model catalog, cached quota (when recently fetched), bridge status, and current session state. Pass `verbose` (`--verbose` / `-v`) for binary paths, worker paths, quota bridge URL, and permission wait diagnostics.
- `/agy-quota`: Shows your current Antigravity quota from `agy usage`.
- `/agy-refresh`: Refreshes the current session's ACP process and stored ACP session ID while preserving OpenCode chat history (recent turns are handed off automatically, up to 64 KB).

Forwarded Antigravity workflow commands (require an `agy-client/*` model): `/agy-goal`, `/plan`, `/grill-me`, `/browser`, `/schedule`, `/teamwork`, `/learn`, `/boost`, `/swarm`.

## Configuration

A minimal install needs no plugin options. Configure runtime settings in **Antigravity Settings**, available in OpenCode Desktop, OpenCode Rune, and the TUI command palette. OpenCode MCP allowlists, quota bridge settings, bridge toggles, fallback authentication, and update checks all live there.

If an older install still has an `options` block in `opencode.jsonc`, the plugin imports those values into saved settings once on startup and then ignores the block. Remove it after the first startup; the plugin reports stale options under **Alerts** in `/agy-status` and in the Settings notice.

### Settings UI (Desktop, Rune & TUI)

- **OpenCode Desktop**: Open **Settings → Antigravity** (always registered).
- **OpenCode Rune**: Open **Settings → Antigravity** (always registered), or run **Antigravity: Show status** from the command palette.
- **OpenCode TUI**: Open the command palette and run **Antigravity: Settings** (always registered).
- **Precedence**: saved UI settings override built-in defaults. `OPENCODE_AGY_QUOTA_BRIDGE_PORT` and `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` override the matching quota bridge fields and lock them read-only. Resetting from the UI clears saved runtime overrides and reverts to built-in defaults.
- **Live vs. `/agy-refresh`**:
  - UI toggles (`gui.*`, `tui.*`), automatic update checks (`updates.autoCheck`), and local quota bridge settings (`quotaBridge.enabled`, `quotaBridge.port`, `quotaBridge.token`) apply immediately without restarting active sessions.
  - Bridge toggles (`codeMode.enabled`, `skills`, `worktrees`), MCP allow/deny lists (`codeMode.mcpAllow`/`mcpDeny`, `mcpForward.*`), and fallback authentication changes apply to new ACP sessions automatically; run `/agy-refresh` (or use the banner action) for active sessions.
- **Quota bridge token security**: Raw tokens are never returned or displayed after saving; the UI only shows masked status and source (`env`, `storage`, or `none`). When `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` is set in the environment, `quotaBridge.token` is read-only and takes precedence over saved tokens.
- **Quota bridge port**: `0` (default) uses an automatic OS-assigned port. Set a port from `1` to `65535` in Settings to pin it. When `OPENCODE_AGY_QUOTA_BRIDGE_PORT` is set, the port field is read-only and the environment value wins.

### Code Mode and MCP servers

Code Mode runs batched read-only scripts in a sandboxed worker and returns compact JSON directly to `agy`:

![Code Mode execute call expanded in OpenCode Web showing batched tools.glob and tools.read with JSON output](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/code-mode.gif)

Two separate allowlists control which OpenCode MCP servers an `agy` session can reach:

- **Code Mode MCP Access** (`codeMode.mcpAllow`): Exposes OpenCode MCP servers inside the read-only Code Mode sandbox (tools that modify files or state are filtered out automatically). Empty by default.
- **ACP MCP Forwarding** (`mcpForward.allow`): Passes OpenCode MCP servers directly into Antigravity's built-in tool loop. Empty by default. OAuth remote MCP servers are excluded from ACP MCP Forwarding.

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
3. Open Antigravity Settings in the TUI or Desktop and apply my answers
   under Code Mode MCP Access and ACP MCP Forwarding. Leave out example
   server names from documentation.
4. Run /agy-status verbose and show me the agy binary path, auth source, and bridge status lines.
```

</details>

### Subagents

- **From `agy` to OpenCode**: Enabled automatically when eligible non-`agy-client` (`mode: "subagent"` or `mode: "all"`) subagents exist (no plugin option needed). Child models follow OpenCode v2 resolution order (explicit `model` override, then the subagent's configured model, then OpenCode's default non-`agy-client` model). Each child session runs at depth one and requests `opencode_agy_client.subagent` permission unless your parent agent policy allows it.

![Antigravity delegating a task to the OpenCode @explore subagent on a non-agy-client model](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/subagents.gif)

- **From OpenCode to `agy`**: Any non-`agy` OpenCode primary can call a configured `agy-client/*` subagent via the `subagent` tool or `@agent` mention. List valid model slugs with `agy models` and add an entry under `agents` in `opencode.jsonc` (or as `.opencode/agents/<name>.md`):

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

Use a new agent name for `agy-client/*` subagents so built-in `explore` and `general` stay available for reverse `agy`-to-OpenCode delegation. Avoid running the `orchestrator` agent on Antigravity Orchestrator models because OpenCode subagents are disabled on those models.

### OpenCode skills

OpenCode skills advertised for the current session are exposed automatically through `opencode-skill` (`load`, `list`) and appear as standard `Skill` tool calls in OpenCode. Skills configured with `autoinvoke: false` stay hidden from instructions and `list`, and can still be loaded explicitly by ID behind an OpenCode `skill` permission check. Turn off the **Skills bridge** toggle in Antigravity Settings to disable this bridge.

![Antigravity loading an OpenCode skill via opencode-skill in OpenCode Web](https://raw.githubusercontent.com/bukanpeneliti/opencode-agy-client/main/docs/assets/skills.gif)

## Reference

<details>
<summary>Settings reference</summary>

| Setting | Default | Description |
| --- | --- | --- |
| **Fallback authentication method** | cached login | Fallback ACP auth method when no OpenCode connection is set: `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`. |
| **Code Mode bridge** | on | Enables the read-only Code Mode sandbox. |
| **Code Mode MCP Access** | none | OpenCode MCP server names exposed read-only inside Code Mode. |
| **Code Mode: Denied MCP servers** | none | OpenCode MCP servers excluded from Code Mode proxying. |
| **Enable MCP forwarding** | on | Enables forwarding of allowlisted OpenCode MCP servers to ACP sessions. |
| **ACP MCP Forwarding** | none | OpenCode MCP servers passed directly to Antigravity's built-in tool loop. |
| **MCP Forward: Denied servers** | none | OpenCode MCP servers excluded from ACP forwarding. |
| **Skills bridge** | on | Enables `opencode-skill`. |
| **Worktrees bridge** | on | Enables `opencode-worktree`. |
| **TUI command palette actions** | on | Shows Antigravity command-palette commands. |
| **TUI quota badge** | Auto | Footer quota badge mode: Auto (hides when `opencode-quota` is active), On, or Off. |
| **TUI sidebar quota panel** | on | Shows the sidebar quota and alert panel. |
| **Desktop command palette actions** | on | Shows Antigravity command-palette commands in OpenCode Desktop. |
| **Desktop quota pill** | on | Shows the composer quota pill in OpenCode Desktop. |
| **Automatic update checks** | on | Runs 24-hour background update checks in TUI and Desktop GUI. |
| **Enable local quota bridge** | on | Serves the HTTP quota bridge on localhost (`127.0.0.1`) at `/quota`. |
| **Quota Bridge port** | `0` (Auto) | Fixed port (`1` to `65535`) or `0` for an automatic OS-assigned port. Falls back to an automatic OS-assigned port on collision. |
| **Quota bridge Bearer token** | generated | Access token (HTTP Bearer, at least 32 characters) for the quota bridge. |

</details>

<details>
<summary>Environment variables</summary>

| Variable | Description |
| --- | --- |
| `AGY_BIN` | Explicit path to the compiled `agy` executable (takes precedence over `PATH`). |
| `ANTIGRAVITY_ACP_AUTH_METHOD` | Fallback auth method override (the saved fallback authentication setting takes precedence). |
| `OPENCODE_AGY_CLIENT_NODE_BIN` | Path to a Node.js `24+` or Bun `1.4+` executable for Code Mode workers. |
| `OPENCODE_AGY_QUOTA_BRIDGE_PORT` | Quota bridge port on localhost (`127.0.0.1`), from `1` to `65535`. Takes precedence over the saved **Quota Bridge port** setting and locks that field read-only. |
| `OPENCODE_AGY_QUOTA_BRIDGE_TOKEN` | Access token (HTTP Bearer) for the quota bridge. Takes precedence over saved UI settings and locks the token input read-only. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `http_proxy`, `https_proxy`, `no_proxy`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` | Forwarded to Code Mode workers when set. |

</details>

<details>
<summary>External quota integration (@slkiser/opencode-quota)</summary>

If you use `@slkiser/opencode-quota` in addition to or without the built-in footer badge:

1. Pin a fixed port (`47921`) under **Antigravity Settings → Quota Bridge port**, or set `OPENCODE_AGY_QUOTA_BRIDGE_PORT=47921` in the OpenCode server environment.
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
<summary>Permissions</summary>

Antigravity's built-in tools map to OpenCode permissions:

- `read`, `search` -> `read`
- `edit`, `delete`, `move` -> `edit`
- `execute` -> `shell`
- `fetch` -> `webfetch`
- Other kinds -> `antigravity.<kind>`

Bridge tools use dedicated permissions:

- Code Mode `execute` -> `antigravity.opencode_execute`
- OpenCode skills -> `skill`
- OpenCode worktrees -> `worktree_list` (`read`), `worktree_create` (`antigravity.opencode_worktree`), `worktree_remove` (`edit`), `session_move` (`antigravity.opencode_session_move`)
- OpenCode subagents -> `opencode_agy_client.subagent`

Scoped "Always Allow" (`save`) patterns are offered for safe targets (`websearch`, workspace-scoped `antigravity.opencode_execute`, `skill`, and single workspace-contained `shell` commands (without pipes, redirection, or shell expansion)), and are automatically omitted on `agy.security.warning`, worktree tools, external/sensitive paths, or compound, redirected, and variable-expanded shell commands.

</details>

<details>
<summary>Troubleshooting</summary>

- **`agy` missing or invalid `AGY_BIN`**: Install Antigravity CLI, sign in with `agy`, and add the executable to `PATH` (or set `AGY_BIN` to the executable path).
- **Windows wrapper script only (`.cmd`, `.bat`, `.ps1`)**: Install the compiled `agy.exe` on `PATH` or point `AGY_BIN` directly to `agy.exe`.
- **`agy` version too old**: Upgrade `agy` to `1.5.1+` for ACP or `1.5.22+` for JSON quota output.
- **Unknown authentication method warning**: Use `oauth-personal`, `oauth-business`, `gemini-api-key`, or `agent-platform`.
- **Code Mode worker missing**: Put Node.js `24+` or Bun `1.4+` on `PATH`, set `OPENCODE_AGY_CLIENT_NODE_BIN`, or turn off the **Code Mode bridge** toggle in Antigravity Settings.
- **Quota port collision (`(auto port fallback)` in `/agy-status verbose`)**: Change **Quota Bridge port** in Antigravity Settings or `OPENCODE_AGY_QUOTA_BRIDGE_PORT` to an unused loopback port.
- **Subagent model access errors**: Configure a non-`agy-client` model included in your OpenCode provider plan.

</details>

## Advanced documentation

See [docs/advanced.md](https://github.com/bukanpeneliti/opencode-agy-client/blob/main/docs/advanced.md) for Plugin Remote Procedure Call (RPC) (`opencode-agy-client/rpc`), TUI badge and sidebar details, Desktop GUI (`./gui-experimental`) and Rune GUI (`src/rune/`), pricing and quota cooldown rules, child-process environment filtering, session and bridge internals, and quota bridge security notes.

## Terms notice

`opencode-agy-client` is a direct ACP client: it spawns the unmodified `agy acp --stdio` binary, keeps Antigravity's default agent, built-in tools, permissions, and agent loop intact, and adds optional capabilities only through standard ACP `mcpServers`. Each user signs in with an individual Antigravity account through `agy`. Credentials stay inside the `agy` runtime, and sharing or pooling Antigravity account access across users is prohibited. Read the [Antigravity Terms](https://antigravity.google/terms) (Section 6 of the Terms of Service (ToS)) and [FAQ](https://antigravity.google/docs/faq) for the full policy.

**Personal-login enforcement notice:** Google's automated enforcement can still suspend personal Antigravity accounts due to false positives or policy lag, and Google's appeal process grants only one reinstatement per account. If you use a personal login (`oauth-personal`), avoid running high-concurrency sessions, automated spawn/kill test loops, or other third-party Antigravity bridges or proxies on the same account. To avoid personal-account suspension risk, authenticate with a `Gemini API key` (`gemini-api-key`) or `Vertex AI / Agent Platform (ADC)` (`agent-platform`).

## Update and uninstall

- **Update**: Run `opencode plugin update`.
- **Pin a version**: Specify an exact version in your OpenCode config (for example, `opencode-agy-client@0.8.0`).
- **Disable**: Prefix the plugin entry in `plugins` with `-`.
- **Remove the Rune plugin**: Run `npm run install:rune -- --uninstall`.

## License

MIT. See [LICENSE](LICENSE).

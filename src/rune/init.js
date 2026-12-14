/**
 * Antigravity (opencode-agy-client) for OpenCode Rune.
 *
 * A window half that ports the Desktop GUI entry to the Rune plugin contract: an Antigravity
 * settings page, a quota/status composer pill, six commands, status and quota dialogs, and a
 * background quota refresh plus 24-hour update check.
 */

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const helpers = require("./helpers.js");

const RPC_ID = "agy-client";
const PROVIDER_ID = "agy-client";
const QUOTA_REFRESH_SECONDS = helpers.QUOTA_REFRESH_INTERVAL_MS / 1000;
const RPC_RETRY_DELAY_SECONDS = 1.5;
const RPC_RETRY_MAX_ATTEMPTS = 2;
const CODE_MODE_FOOTER =
    "Allowlisted read-only OpenCode MCP servers are proxied inside Code Mode. Changes apply to new ACP sessions (run /agy-refresh for active sessions).";
const FORWARD_FOOTER =
    "Forwarded MCP servers are passed directly to agy acp sessions. Changes apply to new ACP sessions (run /agy-refresh for active sessions).";

module.exports = plugin.defineWindow((ctx) => {
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Store = ctx.GetService("Store");
    const Toast = ctx.GetService("Toast");
    const Dialog = ctx.GetService("Dialog");
    const Layout = ctx.GetService("Layout");
    const System = ctx.GetService("System");
    const Popover = ctx.GetService("Popover");

    const changed = ctx.CreateSignal();
    const portEditor = ctx.CreateEditor("");
    const tokenEditor = ctx.CreateEditor("");
    const updatePrefs = Store.Value("update-prefs", { autoCheck: true, lastCheckedAt: 0 });

    let disposed = false;
    let lastLoadedPort = -1;
    let settingsRetryHandle = null;
    let quotaRetryHandle = null;
    const tasks = [];

    const state = {
        snapshot: undefined,
        loading: true,
        saving: false,
        settingsError: "",
        needsRefresh: false,
        updateAvailable: false,
        updateStatus: "idle",
        quotaSessionId: "",
        quotaEntries: [],
        quotaText: "",
        quotaUpdatedAt: 0,
        quotaLoading: false,
        block: { kind: "none" },
        alert: "",
        connected: true,
    };

    function fire() {
        if (!disposed) changed.Fire();
    }

    function trackTask(handle) {
        if (handle) tasks.push(handle);
        return handle;
    }

    function cancelRetry(handle) {
        if (handle && typeof handle.cancel === "function") handle.cancel();
        return null;
    }

    function isTransientRpcUnavailable(err) {
        return helpers.extractRpcError(err).kind === "none" && /rpc is unavailable/i.test(helpers.formatRpcError(err));
    }

    function routedSession() {
        const session = Sessions.Routed();
        if (session === undefined || session === null) return undefined;
        return session;
    }

    function sessionDirectory(session) {
        return session && typeof session.directory === "string" && session.directory !== "" ? session.directory : undefined;
    }

    function providerModel(sessionId) {
        const session = Sessions.Get(sessionId);
        if (!session) return undefined;
        if (session.providerId !== PROVIDER_ID) return undefined;
        return session;
    }

    function isCommandsEnabled() {
        const snapshot = state.snapshot;
        if (!snapshot) return true;
        return snapshot.effective.gui.commands !== false;
    }

    function isQuotaPillEnabled() {
        const snapshot = state.snapshot;
        if (!snapshot) return true;
        return snapshot.effective.gui.quotaPill !== false;
    }

    /** Calls one `agy-client` RPC method and returns its unwrapped output. */
    async function callAgyRpc(method, input, directory) {
        const response = await Server.RpcAsync(RPC_ID, method, input || {}, directory ? { directory: directory } : undefined);
        if (disposed) return undefined;
        return helpers.unwrapRpcPayload(method, response);
    }

    /** Applies a status or `state_changed` block through the shared block/alert transition. */
    function applyBlock(block) {
        if (!block) return undefined;
        const next = helpers.nextBlockAlertState(
            { block: state.block, alert: state.alert },
            { kind: "state_changed", block: block },
            System.Now(),
        );
        state.block = next.block;
        state.alert = next.alert;
        fire();
        return next;
    }

    function applyQuota(sessionId, entries, text, updatedAt) {
        const cleared = helpers.nextBlockAlertState(
            { block: state.block, alert: state.alert },
            { kind: "quota_updated" },
            System.Now(),
        );
        state.block = cleared.block;
        state.alert = cleared.alert;
        state.quotaSessionId = sessionId;
        state.quotaEntries = entries;
        state.quotaText = text;
        state.quotaUpdatedAt = updatedAt;
        fire();
    }

    function commitSnapshot(result) {
        state.snapshot = result;
        syncAutoCheckPref(result);
        if (result.requiresRefresh !== undefined) state.needsRefresh = result.requiresRefresh === true;
        applySnapshotDrafts();
    }

    function applySnapshot(snapshot) {
        state.settingsError = "";
        commitSnapshot(snapshot);
    }

    function applySnapshotDrafts() {
        const snapshot = state.snapshot;
        if (!snapshot) return;
        const portInfo = snapshot.quotaBridgePort;
        if (!portInfo || portInfo.readOnly) return;
        if (portInfo.port !== lastLoadedPort && !portEditor.Focused()) {
            lastLoadedPort = portInfo.port;
            portEditor.SetText(portInfo.port > 0 ? String(portInfo.port) : "0");
        }
    }

    async function loadSettings(attempt) {
        const retryAttempt = typeof attempt === "number" ? attempt : 0;
        settingsRetryHandle = cancelRetry(settingsRetryHandle);
        state.loading = true;
        fire();
        try {
            const raw = await callAgyRpc("getSettings", {}, undefined);
            if (disposed) return;
            const snapshot = helpers.parseSettingsSnapshot(raw);
            if (snapshot) {
                applySnapshot(snapshot);
            } else {
                state.settingsError = "Antigravity settings response was not recognized.";
            }
        } catch (err) {
            if (disposed) return;
            if (!disposed && isTransientRpcUnavailable(err) && retryAttempt < RPC_RETRY_MAX_ATTEMPTS) {
                settingsRetryHandle = task.delay(RPC_RETRY_DELAY_SECONDS, () => {
                    settingsRetryHandle = null;
                    if (!disposed) void loadSettings(retryAttempt + 1);
                });
                state.loading = false;
                fire();
                return;
            }
            state.settingsError = helpers.formatSettingsError(err);
        }
        state.loading = false;
        fire();
    }

    async function saveSettings(method, input, successMessage) {
        state.saving = true;
        fire();
        let saved = false;
        try {
            const result = helpers.parseSettingsChangedEvent(await callAgyRpc(method, input, undefined));
            if (disposed) return false;
            if (result) commitSnapshot(result);
            if (successMessage) Toast.Success("Antigravity", successMessage);
            saved = true;
        } catch (err) {
            if (disposed) return false;
            state.settingsError = helpers.formatSettingsError(err);
            Toast.Error("Antigravity", state.settingsError);
        }
        state.saving = false;
        fire();
        return saved;
    }

    async function mutateSettings(patch, successMessage) {
        if (disposed || state.saving) return false;
        state.settingsError = "";
        return saveSettings("updateSettings", patch, successMessage);
    }

    async function saveQuotaBridgePort() {
        const check = helpers.validateQuotaBridgePortInput(portEditor.Text());
        if (!check.ok) {
            Toast.Error("Antigravity", check.message);
            return;
        }
        await mutateSettings(
            { quotaBridge: { port: check.port } },
            check.port === null ? "Local quota bridge port reset to Auto." : "Local quota bridge port saved.",
        );
    }

    async function saveQuotaBridgeToken() {
        const check = helpers.validateQuotaBridgeToken(tokenEditor.Text());
        if (!check.ok) {
            Toast.Error("Antigravity", check.message);
            return;
        }
        if (await mutateSettings({ quotaBridge: { token: check.token } }, "Quota bridge token saved.")) {
            tokenEditor.SetText("");
        }
    }

    async function clearQuotaBridgeToken() {
        if (await mutateSettings({ quotaBridge: { token: null } }, "Quota bridge token cleared.")) {
            tokenEditor.SetText("");
        }
    }

    async function resetAllSettings() {
        if (disposed || state.saving) return;
        const overrideCount = helpers.countSettingsOverrides(state.snapshot ? state.snapshot.overrides : undefined);
        const body =
            overrideCount > 0
                ? "Clear " +
                  overrideCount +
                  " saved setting" +
                  (overrideCount === 1 ? "" : "s") +
                  " and revert to built-in defaults?"
                : "Revert Antigravity settings to built-in defaults?";
        const confirmed = await Dialog.ConfirmAsync({
            title: "Reset Antigravity settings",
            body: body,
            confirmLabel: "Reset all settings",
            destructive: true,
        });
        if (!confirmed || disposed) return;
        await saveSettings("resetSettings", {}, "Settings reset to defaults.");
    }

    async function runStatus(verbose) {
        const session = routedSession();
        const input = {};
        if (session) input.sessionID = session.id;
        if (verbose) input.verbose = true;
        const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
        try {
            const result = helpers.parseStatusResponse(await callAgyRpc("status", input, sessionDirectory(session)));
            if (disposed) return;
            if (result.block) applyBlock(result.block);
            const markdown = result.markdown !== undefined ? result.markdown : result.summary;
            Dialog.Open(verbose ? "status.verbose" : "status", { title: title, markdown: markdown });
        } catch (err) {
            if (disposed) return;
            Toast.Error(title, helpers.formatRpcError(err));
        }
    }

    async function runQuota() {
        const session = routedSession();
        state.quotaLoading = true;
        fire();
        try {
            const res = helpers.parseQuotaResponse(await callAgyRpc("quota", {}, sessionDirectory(session)));
            if (disposed) return;
            const now = System.Now();
            applyQuota(session ? session.id : "", res.entries, res.text, now);
            Dialog.Open("quota", { text: helpers.formatQuotaDialogMessage(res.entries, res.text, now) });
        } catch (err) {
            if (disposed) return;
            applyBlock(helpers.extractRpcError(err));
            Toast.Error("Antigravity Quota", helpers.formatRpcError(err));
        }
        state.quotaLoading = false;
        fire();
    }

    async function refreshQuota(showErrors, attempt) {
        const retryAttempt = typeof attempt === "number" ? attempt : 0;
        quotaRetryHandle = cancelRetry(quotaRetryHandle);
        const session = routedSession();
        if (!session) return;
        if (helpers.isBlockActive(state.block, System.Now())) return;
        state.quotaLoading = true;
        state.quotaSessionId = session.id;
        fire();
        try {
            const res = helpers.parseQuotaResponse(await callAgyRpc("quota", {}, sessionDirectory(session)));
            if (disposed) return;
            applyQuota(session.id, res.entries, res.text, System.Now());
        } catch (err) {
            if (disposed) return;
            if (
                !disposed &&
                !showErrors &&
                isTransientRpcUnavailable(err) &&
                retryAttempt < RPC_RETRY_MAX_ATTEMPTS &&
                !helpers.isBlockActive(state.block, System.Now())
            ) {
                quotaRetryHandle = task.delay(RPC_RETRY_DELAY_SECONDS, () => {
                    quotaRetryHandle = null;
                    if (!disposed && !helpers.isBlockActive(state.block, System.Now())) void refreshQuota(false, retryAttempt + 1);
                });
                state.quotaLoading = false;
                fire();
                return;
            }
            const block = helpers.extractRpcError(err);
            if (block.kind !== "none") {
                applyBlock(block);
            } else {
                state.alert = helpers.formatRpcError(err);
                fire();
            }
            if (showErrors) Toast.Error("Antigravity Quota", helpers.formatRpcError(err));
        }
        state.quotaLoading = false;
        fire();
    }

    async function runRefresh() {
        const session = routedSession();
        if (!session) {
            Toast.Info("Antigravity", "Open a session first to refresh its Antigravity ACP session.");
            return;
        }
        try {
            await callAgyRpc("reset", { sessionID: session.id }, sessionDirectory(session));
            if (disposed) return;
            state.needsRefresh = false;
            fire();
            Toast.Success(
                "Antigravity ACP session refreshed",
                "Your OpenCode chat history is preserved; the next message will start a fresh ACP session with recent chat context carried over (up to 64 KB).",
            );
        } catch (err) {
            if (disposed) return;
            Toast.Error("Antigravity: Refresh ACP session", helpers.formatRpcError(err));
        }
    }

    function syncAutoCheckPref(snapshot) {
        if (!snapshot || !snapshot.effective || !snapshot.effective.updates) return;
        const nextAutoCheck = snapshot.effective.updates.autoCheck !== false;
        const prefs = updatePrefs.Get();
        if (!prefs || prefs.autoCheck !== nextAutoCheck) {
            updatePrefs.Set({
                autoCheck: nextAutoCheck,
                lastCheckedAt: prefs && typeof prefs.lastCheckedAt === "number" ? prefs.lastCheckedAt : 0,
            });
        }
    }

    function recordLastCheckedAt(nowMs) {
        const prefs = updatePrefs.Get();
        const next = {
            autoCheck: prefs && prefs.autoCheck === false ? false : true,
            lastCheckedAt: nowMs,
        };
        updatePrefs.Set(next);
    }

    function pluginLocation(directory) {
        return directory ? "?location%5Bdirectory%5D=" + Server.EncodeUri(directory) : "";
    }

    function pluginResponseError(response, fallback) {
        let message = "";
        if (helpers.isRecord(response)) {
            if (helpers.isRecord(response.json) && typeof response.json.message === "string") {
                message = response.json.message;
            }
            if (message === "" && typeof response.text === "string") message = helpers.normalizeSingleLine(response.text);
            if (message === "" && typeof response.error === "string") message = response.error;
        }
        const error = { type: "rpc.plugin", message: message !== "" ? message : fallback };
        if (helpers.isRecord(response) && typeof response.status === "number") error.status = response.status;
        return error;
    }

    async function requestPlugin(path, body, fallback) {
        const response = await Server.RequestAsync(body === undefined ? "GET" : "POST", path, body);
        if (!response || response.ok !== true) {
            throw pluginResponseError(response, fallback);
        }
        return helpers.extractPluginList(helpers.isRecord(response.json) ? response.json : undefined);
    }

    /** Runs one install request through the shared update adapter hooks. */
    async function installPluginUpdate(target) {
        if (disposed || !target || state.updateStatus === "updating") return;
        const adapter = updateFlowAdapter();
        adapter.setStatus("updating");
        const stopUpdating = adapter.showUpdating();
        try {
            await adapter.updatePlugin(target);
            if (disposed) return;
            adapter.setUpdateAvailable(false);
            adapter.showUpdated();
        } catch (err) {
            if (!disposed) adapter.showError(helpers.formatRpcError(err));
        } finally {
            stopUpdating();
            adapter.setStatus("idle");
        }
    }

    /** Adapts the shared update flow to Rune's toast, dialog, and `Server.RequestAsync` surfaces. */
    function updateFlowAdapter() {
        const directory = sessionDirectory(routedSession());
        return {
            isAborted: () => disposed,
            getStatus: () => state.updateStatus,
            setStatus: (status) => {
                state.updateStatus = status;
                fire();
            },
            setUpdateAvailable: (available) => {
                state.updateAvailable = available === true;
                fire();
            },
            listPlugins: () =>
                requestPlugin(
                    "/api/plugin" + pluginLocation(directory),
                    undefined,
                    "The server's plugin list could not be loaded.",
                ),
            checkPlugin: (target) =>
                requestPlugin(
                    "/api/plugin/check" + pluginLocation(directory),
                    { target: target },
                    "The server could not check for plugin updates.",
                ),
            updatePlugin: (target) =>
                requestPlugin(
                    "/api/plugin/update" + pluginLocation(directory),
                    { targets: [target] },
                    "The update did not install. Check the server's plugin list and try again.",
                ),
            recordLastCheckedAt: () => {
                recordLastCheckedAt(System.Now());
            },
            showInfo: (message) => {
                Toast.Info("Antigravity Updates", message);
            },
            showAutoUpdateAvailable: (version, install) => {
                Toast.Show({
                    title: "Antigravity Update Available",
                    description: helpers.formatUpdateAvailableMessage(version),
                    variant: "default",
                    duration: 10,
                    actions: [
                        {
                            label: "Install update",
                            variant: "primary",
                            run: () => {
                                if (install) void installPluginUpdate(install.target);
                            },
                        },
                    ],
                });
            },
            confirmInstall: (version) =>
                Dialog.ConfirmAsync({
                    title: "Antigravity Update Available",
                    body:
                        helpers.formatUpdateAvailableMessage(version) +
                        " OpenCode will download the update and reload the plugin.",
                    confirmLabel: "Install update",
                    cancelLabel: "Later",
                }),
            showUpdating: () => {
                const loadingToast = Toast.Show({
                    title: "Updating opencode-agy-client",
                    description: "Downloading and installing update...",
                    variant: "loading",
                    persistent: true,
                });
                return () => loadingToast.Dismiss();
            },
            showUpdated: () => {
                Toast.Success(
                    "Antigravity Updated",
                    "opencode-agy-client updated. Reload or restart OpenCode Rune if needed for Rune plugin changes.",
                );
            },
            showError: (message) => {
                Toast.Error("Antigravity Updates", message);
            },
            describeUnavailableInstall: (install) => {
                if (install.kind === "local") return helpers.formatLocalInstallMessage(install.path);
                if (install.kind === "other") {
                    return (
                        "opencode-agy-client is installed from " +
                        (install.sourceType || "another source") +
                        "; manage updates for that source."
                    );
                }
                return "opencode-agy-client was not found in the server's plugin list.";
            },
            reportAutoCheckErrors: true,
        };
    }

    async function runCheckForUpdates(manual) {
        if (disposed) return;
        await helpers.runAgyUpdateFlow(updateFlowAdapter(), { manual: manual });
    }

    async function toggleAutoUpdateCheck() {
        const prefs = updatePrefs.Get();
        const currentEnabled = state.snapshot
            ? state.snapshot.effective.updates.autoCheck !== false
            : !(prefs && prefs.autoCheck === false);
        const nextEnabled = !currentEnabled;
        if (state.snapshot) {
            await mutateSettings(
                { updates: { autoCheck: nextEnabled } },
                nextEnabled ? "Automatic update checks are on." : "Automatic update checks are off.",
            );
            return;
        }
        updatePrefs.Set({ autoCheck: nextEnabled, lastCheckedAt: prefs ? prefs.lastCheckedAt : 0 });
        Toast.Info("Antigravity", nextEnabled ? "Automatic update checks are on." : "Automatic update checks are off.");
        fire();
    }

    function renderSwitch(key, label, checked, disabled, onToggle) {
        return ui.switch({
            key: key,
            label: label,
            checked: checked,
            disabled: disabled,
            onChange: (event) => {
                onToggle(event.checked === true);
            },
        });
    }

    const TOGGLE_ROWS = [
        {
            section: "desktop-tui",
            id: "agy-gui-quota-pill",
            title: "Desktop quota pill",
            description: "Show the Antigravity quota and status pill above the composer in OpenCode Desktop.",
            read: (effective) => effective.gui.quotaPill,
            patch: (next) => ({ gui: { quotaPill: next } }),
        },
        {
            section: "desktop-tui",
            id: "agy-gui-commands",
            title: "Desktop command palette actions",
            description: "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette.",
            read: (effective) => effective.gui.commands,
            patch: (next) => ({ gui: { commands: next } }),
        },
        {
            section: "desktop-tui",
            id: "agy-tui-quota-indicator",
            title: "TUI quota badge",
            description: "Show the Antigravity quota badge in the TUI prompt footer (Auto hides when opencode-quota is active).",
            options: helpers.TUI_QUOTA_INDICATOR_OPTIONS,
            read: (effective) => helpers.quotaIndicatorToSelectValue(effective.tui.quotaIndicator),
            patch: (value) => ({ tui: { quotaIndicator: helpers.selectValueToQuotaIndicator(value) } }),
        },
        {
            section: "desktop-tui",
            id: "agy-tui-sidebar",
            title: "TUI sidebar quota panel",
            description: "Show Antigravity quota groups and alerts in the TUI sidebar.",
            read: (effective) => effective.tui.sidebar,
            patch: (next) => ({ tui: { sidebar: next } }),
        },
        {
            section: "desktop-tui",
            id: "agy-tui-commands",
            title: "TUI command palette actions",
            description: "Register Antigravity commands in the TUI command palette.",
            read: (effective) => effective.tui.commands,
            patch: (next) => ({ tui: { commands: next } }),
        },
        {
            section: "updates",
            id: "agy-updates-auto-check",
            title: "Automatic update checks",
            description: "Check for opencode-agy-client npm package updates every 24 hours.",
            read: (effective) => effective.updates.autoCheck,
            patch: (next) => ({ updates: { autoCheck: next } }),
        },
        {
            section: "bridges",
            id: "agy-bridge-code-mode",
            title: "Code Mode bridge",
            description: "Expose the read-only Code Mode MCP server (code) to Antigravity sessions.",
            read: (effective) => effective.codeMode.enabled,
            patch: (next) => ({ codeMode: { enabled: next } }),
        },
        {
            section: "bridges",
            id: "agy-bridge-skills",
            title: "Skills bridge",
            description: "Expose the read-only opencode-skill MCP server for OpenCode skills.",
            read: (effective) => effective.skills,
            patch: (next) => ({ skills: next }),
        },
        {
            section: "bridges",
            id: "agy-bridge-worktrees",
            title: "Worktrees bridge",
            description: "Expose the opencode-worktree MCP server for git worktree management.",
            read: (effective) => effective.worktrees,
            patch: (next) => ({ worktrees: next }),
        },
        {
            section: "bridges",
            id: "agy-bridge-auth-method",
            title: "Fallback authentication method",
            description: "Authentication method passed to agy acp when no explicit account login is configured.",
            options: helpers.AUTH_METHOD_OPTIONS,
            read: (effective) => effective.authMethod,
            patch: (value) => ({ authMethod: value }),
        },
        {
            section: "mcp-forward",
            id: "agy-mcp-forward-enabled",
            title: "Enable MCP forwarding",
            description: "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions.",
            read: (effective) => effective.mcpForward.enabled,
            patch: (next) => ({ mcpForward: { enabled: next } }),
        },
        {
            section: "quota-bridge",
            id: "agy-quota-bridge-enabled",
            title: "Enable local quota bridge",
            description: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota.",
            read: (effective) => effective.quotaBridge.enabled,
            patch: (next) => ({ quotaBridge: { enabled: next } }),
            message: (next) => (next ? "Local quota bridge enabled." : "Local quota bridge disabled."),
        },
    ];

    function renderToggleRows(section, effective) {
        const rows = [];
        for (let i = 0; i < TOGGLE_ROWS.length; i += 1) {
            const row = TOGGLE_ROWS[i];
            if (row.section !== section) continue;
            const control =
                row.options !== undefined
                    ? ui.select({
                          key: row.id + "-select",
                          label: row.title,
                          options: row.options,
                          value: row.read(effective),
                          disabled: state.saving,
                          onChange: (event) => {
                              void mutateSettings(row.patch(event.value));
                          },
                      })
                    : renderSwitch(row.id + "-switch", row.title, row.read(effective), state.saving, (next) => {
                          void mutateSettings(row.patch(next), row.message ? row.message(next) : undefined);
                      });
            rows.push(ui.settingsRow({ id: row.id, title: row.title, description: row.description }, control));
        }
        return rows;
    }

    function renderSection(key, title, rows, footer) {
        if (footer === undefined) return ui.settingsList({ key: key, title: title }, rows);
        return ui.col({ key: key, w: "full", gap: 8 }, [
            ui.settingsList({ title: title }, rows),
            ui.text(footer, { size: 12, color: "text-weak", wrap: true, px: 2 }),
        ]);
    }

    function renderMcpRows(serverRows, scope, allow, deny, patch) {
        return ui.each(
            serverRows,
            (row) => "agy-mcp-" + scope + "-" + row.name,
            (row) =>
                [row.name, row.mode, row.description, row.available, row.eligible, state.saving].join("|"),
            (row) =>
                renderMcpRow(row, scope, (serverName, mode) => {
                    const updated = helpers.applyMcpServerMode(allow, deny, serverName, mode);
                    void mutateSettings(patch(updated));
                }),
        );
    }

    function renderMcpRow(row, scope, onMode) {
        const scopeLabel = scope === "codeMode" ? "Code Mode" : "ACP MCP forwarding";
        const rowKey = "agy-mcp-" + scope + "-" + row.name;
        if (!row.available) {
            return ui.settingsRow({ key: rowKey, title: row.name, description: row.description }, ui.button({
                key: rowKey + "-remove",
                text: "Remove",
                icon: "trash",
                variant: "ghost",
                size: "small",
                disabled: state.saving,
                onPress: () => {
                    onMode(row.name, "default");
                },
            }));
        }
        return ui.settingsRow({ key: rowKey, title: row.name, description: row.description }, ui.select({
            key: rowKey + "-mode",
            label: row.name + " (" + scopeLabel + ")",
            options: helpers.MCP_ACCESS_SELECT_OPTIONS,
            value: row.mode,
            disabled: state.saving || (!row.eligible && row.mode === "default"),
            onChange: (event) => {
                onMode(row.name, event.value);
            },
        }));
    }

    function renderMcpSection(options) {
        const snapshot = state.snapshot;
        const lists = options.lists(snapshot.effective);
        const serverRows = helpers.buildMcpServerRows(snapshot.availableMcpServers, lists.allow, lists.deny, options.scope);
        const rows = options.leadingRows(serverRows);
        if (serverRows.length === 0) {
            if (options.emptyRow !== undefined) rows.push(options.emptyRow());
        } else {
            rows.push(...renderMcpRows(serverRows, options.scope, lists.allow, lists.deny, options.patch));
        }
        return renderSection(options.key, options.title, rows, options.footer);
    }

    function renderNoticeSection() {
        const snapshot = state.snapshot;
        const rows = [];
        if (snapshot && snapshot.legacyOptionsNotice) {
            rows.push(
                ui.settingsRow({
                    key: "agy-notice-legacy",
                    title: "Old opencode.json(c) options",
                    description: snapshot.legacyOptionsNotice,
                }),
            );
        }
        if (state.settingsError) {
            rows.push(
                ui.settingsRow({
                    key: "agy-notice-error",
                    title: "Settings error",
                    description: state.settingsError,
                }),
            );
        }
        if (state.needsRefresh) {
            const session = routedSession();
            rows.push(
                ui.settingsRow(
                    {
                        key: "agy-notice-refresh",
                        title: "Active ACP sessions need refresh",
                        description:
                            "Bridge, MCP, or authentication settings changed. New ACP sessions pick them up automatically; run /agy-refresh for active sessions.",
                    },
                    session
                        ? ui.button({
                              key: "agy-notice-refresh-button",
                              text: "Refresh active session",
                              icon: "refresh",
                              variant: "contrast",
                              size: "small",
                              onPress: () => {
                                  void runRefresh();
                              },
                          })
                        : undefined,
                ),
            );
        }
        if (rows.length === 0) return undefined;
        return renderSection("agy-notice", "Notice", rows);
    }

    function renderDesktopTuiSection() {
        const effective = state.snapshot.effective;
        return renderSection(
            "agy-section-desktop-tui",
            "Desktop & TUI",
            renderToggleRows("desktop-tui", effective),
            "UI changes apply immediately without restarting active sessions.",
        );
    }

    function renderUpdatesSection() {
        const effective = state.snapshot.effective;
        const rows = renderToggleRows("updates", effective);
        rows.push(
            ui.settingsRow(
                {
                    id: "agy-updates-check-now",
                    title: "Check for updates",
                    description: state.updateAvailable
                        ? "An opencode-agy-client update is available to install."
                        : "Check npm for a newer opencode-agy-client release and install if available.",
                },
                ui.button({
                    key: "agy-updates-check-now-button",
                    text: state.updateAvailable ? "Install update" : "Check for updates",
                    icon: "download",
                    variant: state.updateAvailable ? "contrast" : "neutral",
                    size: "small",
                    loading: state.updateStatus !== "idle",
                    disabled: state.saving && state.updateStatus === "idle",
                    onPress: () => {
                        void runCheckForUpdates(true);
                    },
                }),
            ),
        );
        return renderSection("agy-section-updates", "Updates", rows);
    }

    function renderBridgesSection() {
        const effective = state.snapshot.effective;
        return renderSection(
            "agy-section-bridges",
            "Bridges & Authentication",
            renderToggleRows("bridges", effective),
            "Bridge and authentication changes apply to new ACP sessions. Run /agy-refresh for active sessions.",
        );
    }

    function renderCodeModeSection() {
        return renderMcpSection({
            key: "agy-section-code-mode",
            title: "Code Mode MCP Access",
            footer: CODE_MODE_FOOTER,
            scope: "codeMode",
            lists: (effective) => ({ allow: effective.codeMode.mcpAllow, deny: effective.codeMode.mcpDeny }),
            patch: (updated) => ({ codeMode: { mcpAllow: updated.allow, mcpDeny: updated.deny } }),
            leadingRows: (serverRows) => [
                ui.settingsRow({
                    id: "agy-codemode-mcp",
                    title:
                        serverRows.length === 0
                            ? "No OpenCode MCP servers detected"
                            : "Code Mode MCP allowlist & denylist",
                    description:
                        serverRows.length === 0
                            ? "Add MCP servers in opencode.jsonc to allowlist or denylist them for Code Mode."
                            : "Select Allow, Deny, or Default for each OpenCode MCP server.",
                }),
            ],
        });
    }

    function renderForwardSection() {
        return renderMcpSection({
            key: "agy-section-forward",
            title: "ACP MCP Forwarding",
            footer: FORWARD_FOOTER,
            scope: "mcpForward",
            lists: (effective) => ({ allow: effective.mcpForward.allow, deny: effective.mcpForward.deny }),
            patch: (updated) => ({ mcpForward: { allow: updated.allow, deny: updated.deny } }),
            leadingRows: () => renderToggleRows("mcp-forward", state.snapshot.effective),
            emptyRow: () =>
                ui.settingsRow({
                    key: "agy-mcp-forward-empty",
                    title: "No OpenCode MCP servers detected",
                    description: "Add MCP servers in opencode.jsonc to configure forwarding allow/deny lists.",
                }),
        });
    }

    function renderValidationText(message) {
        return ui.text(message, { size: 12, color: "status-danger", wrap: true });
    }

    function renderPortControl() {
        const portInfo = state.snapshot.quotaBridgePort;
        if (portInfo.readOnly) {
            return ui.field({
                key: "agy-quota-bridge-port-field",
                editor: portEditor,
                label: "Quota bridge port",
                readOnly: true,
                disabled: true,
                placeholder: portInfo.port > 0 ? String(portInfo.port) : "Set via OPENCODE_AGY_QUOTA_BRIDGE_PORT",
            });
        }
        const portCheck = helpers.validateQuotaBridgePortInput(portEditor.Text());
        const invalid = portEditor.Text().trim() !== "" && !portCheck.ok;
        const controls = ui.row({ key: "agy-quota-bridge-port-controls-row", gap: 8, align: "center" }, [
            ui.field({
                key: "agy-quota-bridge-port-field",
                editor: portEditor,
                label: "Quota bridge port",
                invalid: invalid,
                disabled: state.saving,
                placeholder: portInfo.port > 0 ? String(portInfo.port) + " (saved)" : "0 = Auto (OS-assigned)",
                onSubmit: () => {
                    void saveQuotaBridgePort();
                },
            }),
            ui.button({
                key: "agy-quota-bridge-port-save",
                text: "Save",
                variant: "contrast",
                size: "small",
                disabled: state.saving || !portCheck.ok,
                onPress: () => {
                    void saveQuotaBridgePort();
                },
            }),
        ]);
        if (!invalid) return controls;
        return ui.col({ key: "agy-quota-bridge-port-controls", w: "full", gap: 4 }, [
            controls,
            renderValidationText(portCheck.message),
        ]);
    }

    function renderTokenControl() {
        const tokenInfo = state.snapshot.quotaBridgeToken;
        const overrides = state.snapshot.overrides;
        if (tokenInfo.readOnly) {
            return ui.field({
                key: "agy-quota-bridge-token-field",
                editor: tokenEditor,
                label: "Quota bridge access token",
                secure: true,
                readOnly: true,
                disabled: true,
                placeholder: tokenInfo.masked ? tokenInfo.masked : "Set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
            });
        }
        const tokenCheck = helpers.validateQuotaBridgeToken(tokenEditor.Text());
        const invalid = tokenEditor.Text().trim() !== "" && !tokenCheck.ok;
        const canClear =
            (overrides.quotaBridge && overrides.quotaBridge.hasTokenOverride === true) || tokenInfo.source === "storage";
        const controls = [
            ui.field({
                key: "agy-quota-bridge-token-field",
                editor: tokenEditor,
                label: "Quota bridge access token",
                secure: true,
                invalid: invalid,
                disabled: state.saving,
                placeholder: "Enter new token (32+ chars)",
                onSubmit: () => {
                    void saveQuotaBridgeToken();
                },
            }),
            ui.button({
                key: "agy-quota-bridge-token-save",
                text: "Save",
                variant: "contrast",
                size: "small",
                disabled: state.saving || !tokenCheck.ok,
                onPress: () => {
                    void saveQuotaBridgeToken();
                },
            }),
        ];
        if (canClear) {
            controls.push(
                ui.button({
                    key: "agy-quota-bridge-token-clear",
                    text: "Clear",
                    variant: "neutral",
                    size: "small",
                    disabled: state.saving,
                    onPress: () => {
                        void clearQuotaBridgeToken();
                    },
                }),
            );
        }
        const tokenRow = ui.row({ key: "agy-quota-bridge-token-controls-row", gap: 8, align: "center" }, controls);
        if (!invalid) return tokenRow;
        return ui.col({ key: "agy-quota-bridge-token-controls", w: "full", gap: 4 }, [
            tokenRow,
            renderValidationText(tokenCheck.message),
        ]);
    }

    function renderQuotaBridgeSection() {
        const snapshot = state.snapshot;
        const rows = renderToggleRows("quota-bridge", snapshot.effective);
        rows.push(
            ui.settingsRow(
                {
                    id: "agy-quota-bridge-port",
                    title: "Quota bridge port",
                    description: helpers.describeQuotaBridgePort(snapshot.quotaBridgePort),
                },
                renderPortControl(),
            ),
            ui.settingsRow(
                {
                    id: "agy-quota-bridge-token",
                    title: "Quota bridge access token",
                    description: helpers.describeQuotaBridgeToken(snapshot.quotaBridgeToken),
                },
                renderTokenControl(),
            ),
        );
        return renderSection(
            "agy-section-quota-bridge",
            "Quota Bridge",
            rows,
            "Quota bridge changes apply immediately without restarting active sessions.",
        );
    }

    function renderResetSection() {
        const overrideCount = helpers.countSettingsOverrides(state.snapshot.overrides);
        return renderSection("agy-section-reset", "Reset", [
            ui.settingsRow(
                {
                    id: "agy-settings-reset",
                    title: "Reset Antigravity settings",
                    description:
                        overrideCount > 0
                            ? "Clear " +
                              overrideCount +
                              " saved setting" +
                              (overrideCount === 1 ? "" : "s") +
                              " and revert to built-in defaults."
                            : "No saved settings; currently using built-in defaults.",
                },
                ui.button({
                    key: "agy-settings-reset-button",
                    text: "Reset all settings",
                    icon: "reset",
                    variant: "danger",
                    size: "small",
                    disabled: state.saving || overrideCount === 0,
                    onPress: () => {
                        void resetAllSettings();
                    },
                }),
            ),
        ]);
    }

    function settingsVersion() {
        return [changed.Version(), String(portEditor.Version()), String(tokenEditor.Version())].join("|");
    }

    function renderSettingsPage(view) {
        return view.Memo("agy-settings-page", settingsVersion(), () => {
            if (state.loading && !state.snapshot) {
                return ui.row({ key: "agy-settings-loading", w: "full", gap: 10, align: "center", py: 24 }, [
                    ui.loader({ size: 16 }),
                    ui.text("Loading Antigravity settings\u2026", { size: 13, color: "text-weak" }),
                ]);
            }
            if (!state.snapshot) {
                return ui.col({ key: "agy-settings-error", w: "full", gap: 12, py: 24 }, [
                    ui.text(state.settingsError || "Antigravity settings are unavailable.", {
                        size: 13,
                        color: "status-danger",
                        wrap: true,
                    }),
                    ui.button({
                        key: "agy-settings-retry",
                        text: "Retry",
                        icon: "refresh",
                        variant: "neutral",
                        size: "small",
                        onPress: () => {
                            void loadSettings();
                        },
                    }),
                ]);
            }

            const sections = [];
            const notice = renderNoticeSection();
            if (notice) sections.push(notice);
            sections.push(renderDesktopTuiSection());
            sections.push(renderUpdatesSection());
            sections.push(renderBridgesSection());
            sections.push(renderCodeModeSection());
            sections.push(renderForwardSection());
            sections.push(renderQuotaBridgeSection());
            sections.push(renderResetSection());

            return ui.col({ key: "agy-settings-sections", w: "full", gap: 22, pb: 24 }, sections);
        });
    }

    function renderSettingsActions(view) {
        return view.Memo("agy-settings-actions", settingsVersion(), () => {
            return ui.row({ key: "agy-settings-actions-row", gap: 8, align: "center" }, [
                ui.button({
                    key: "agy-settings-refresh",
                    text: "Refresh",
                    icon: "refresh",
                    variant: "neutral",
                    size: "small",
                    disabled: state.saving,
                    onPress: () => {
                        void loadSettings();
                    },
                }),
            ]);
        });
    }

    ctx.AddSettingsPage({
        id: "antigravity",
        title: "Antigravity",
        description: "Antigravity bridges, MCP access, and local quota bridge",
        icon: "antigravity",
        render: renderSettingsPage,
        renderActions: renderSettingsActions,
    });

    function pillMenuVersion(sessionId) {
        const entries = state.quotaSessionId === sessionId ? state.quotaEntries : [];
        const percents = entries.map((entry) => String(entry.percentRemaining)).join(",");
        return [
            changed.Version(),
            sessionId,
            state.quotaSessionId,
            state.quotaLoading ? "loading" : "idle",
            state.alert,
            state.block.kind + ":" + String(state.block.untilMs),
            state.updateStatus,
            state.updateAvailable ? "update" : "current",
            String(state.quotaUpdatedAt),
            percents,
        ].join("|");
    }

    function pillDetailColor(tone) {
        if (tone === "danger") return "status-danger";
        if (tone === "warning") return "status-warning";
        if (tone === "success") return "status-success";
        return "text-weak";
    }

    function pillRowLead(row, labelSize) {
        const lead = [];
        if (typeof row.icon === "string" && row.icon !== "") {
            const iconProps = { size: 13 };
            if (row.tone !== undefined) iconProps.tone = row.tone;
            lead.push(ui.icon(row.icon, iconProps));
        }
        lead.push(ui.text(row.label, { size: labelSize, truncate: true, grow: 1 }));
        return lead;
    }

    function renderPillInfoRow(row) {
        const children =
            typeof row.percent === "number"
                ? [
                      ui.progressCircle({
                          percentage: row.percent,
                          size: 14,
                          track: "border-weak",
                          progress: pillDetailColor(row.tone),
                      }),
                      ui.text(row.label, { size: 11, truncate: true, grow: 1 }),
                  ]
                : pillRowLead(row, 11);
        if (row.detail !== undefined) {
            if (row.id === "alert" && typeof row.detail === "string" && row.detail !== "") {
                children.push(ui.badge({ text: row.detail }));
            } else {
                children.push(ui.text(row.detail, { size: 11, tabular: true, color: pillDetailColor(row.tone) }));
            }
        }
        return ui.row(
            { key: "agy-pill-row-" + row.id, w: "full", align: "center", justify: "between", gap: 8, px: 8, py: 4 },
            children,
        );
    }

    function renderPillActionRow(row) {
        const children = pillRowLead(row, 12);
        if (row.detail !== undefined) {
            children.push(ui.text(row.detail, { size: 11, color: pillDetailColor(row.tone) }));
        }
        return ui.row(
            {
                key: "agy-pill-action-" + row.id,
                w: "full",
                align: "center",
                justify: "between",
                gap: 8,
                px: 8,
                py: 5,
                radius: 6,
                cursor: "pointer",
                hover: "surface-hover",
                onPress: () => {
                    Popover.Close();
                    row.run();
                },
            },
            children,
        );
    }

    function buildPillViewForSession(sessionId) {
        const session = providerModel(sessionId);
        if (!session) return undefined;
        const entries = state.quotaSessionId === session.id ? state.quotaEntries : [];
        const view = helpers.buildComposerPillView({
            providerID: session.providerId,
            modelID: session.modelId,
            entries: entries,
            loading: state.quotaLoading && state.quotaSessionId === session.id,
            hasError: state.alert !== "",
            idleIcon: "antigravity",
            block: state.block,
            alert: state.alert,
            updateAvailable: state.updateAvailable,
            nowMs: System.Now(),
            actions: {
                showStatus: () => {
                    void runStatus(false);
                },
                showVerboseStatus: () => {
                    void runStatus(true);
                },
                showQuota: () => {
                    void runQuota();
                },
                refreshSession: () => {
                    void runRefresh();
                },
                checkForUpdates: () => {
                    void runCheckForUpdates(true);
                },
            },
        });
        return view;
    }

    ctx.AddComposerPill({
        id: "quota",
        show: (props) => {
            if (!isQuotaPillEnabled()) return null;
            const view = buildPillViewForSession(props.sessionId);
            return view === undefined ? null : view;
        },
        renderMenu: (view, props) => {
            return view.Memo("agy-quota-pill-menu-" + props.sessionId, pillMenuVersion(props.sessionId), () => {
                const pillView = buildPillViewForSession(props.sessionId);
                if (pillView === undefined) return null;
                const infoRows = [];
                const actionRows = [];
                for (const row of pillView.rows) {
                    if (row.kind === "action") actionRows.push(row);
                    else infoRows.push(row);
                }
                const children = [];
                for (const row of infoRows) children.push(renderPillInfoRow(row));
                if (infoRows.length > 0 && actionRows.length > 0) {
                    children.push(ui.divider({ key: "agy-pill-divider", mx: 6, my: 4 }));
                }
                for (const row of actionRows) children.push(renderPillActionRow(row));
                return ui.col({ key: "agy-pill-menu", w: "full", gap: 1, pad: 6 }, children);
            });
        },
    });

    const COMMAND_RUNNERS = {
        status: () => runStatus(false),
        "status.verbose": () => runStatus(true),
        quota: () => runQuota(),
        refresh: () => runRefresh(),
        "update.check": () => runCheckForUpdates(true),
        "update.auto": () => toggleAutoUpdateCheck(),
    };

    for (let i = 0; i < helpers.AGY_COMMAND_DESCRIPTORS.length; i += 1) {
        const descriptor = helpers.AGY_COMMAND_DESCRIPTORS[i];
        ctx.AddCommand({
            id: descriptor.id,
            title: descriptor.title,
            description: descriptor.description,
            keywords: descriptor.keywords,
            group: descriptor.group,
            enabled: () => isCommandsEnabled(),
            run: COMMAND_RUNNERS[descriptor.id],
        });
    }

    function copyDialogText(text, title) {
        try {
            System.CopyText(text);
        } catch (err) {
            Toast.Error(title, helpers.formatRpcError(err));
            return;
        }
        Toast.Info(title);
    }

    function renderTextDialog(options) {
        const bodyProps = {
            key: options.keyPrefix + "-dialog-body",
            w: "full",
            grow: 1,
            minH: 0,
            scrollY: true,
            px: 16,
            py: 4,
        };
        if (options.bodyGap !== undefined) bodyProps.gap = options.bodyGap;
        return ui.col({ key: options.keyPrefix + "-dialog", w: "full", h: "full", gap: 12 }, [
            ui.dialogHeader({ title: options.heading, description: options.description }),
            ui.col(bodyProps, [options.body]),
            ui.row(
                { key: options.keyPrefix + "-dialog-actions", w: "full", gap: 8, justify: "end", px: 16, pt: 4, pb: 16 },
                [
                    ui.button({
                        key: options.keyPrefix + "-dialog-copy",
                        text: "Copy",
                        icon: "copy",
                        variant: "neutral",
                        size: "small",
                        onPress: () => {
                            copyDialogText(options.copyText, options.copyTitle);
                        },
                    }),
                    ui.button({
                        key: options.keyPrefix + "-dialog-close",
                        text: "Close",
                        variant: "contrast",
                        size: "small",
                        onPress: () => {
                            Dialog.Close();
                        },
                    }),
                ],
            ),
        ]);
    }

    function renderStatusDialog(_view, props) {
        const data = helpers.isRecord(props.data) ? props.data : {};
        const markdown = typeof data.markdown === "string" ? data.markdown : "";
        const heading = typeof data.title === "string" && data.title !== "" ? data.title : "Antigravity Status";
        return renderTextDialog({
            keyPrefix: "agy-status",
            heading: heading,
            description: "Antigravity ACP bridge and session status",
            body: ui.markdown({ source: markdown, size: 13, lineHeight: 20, selectable: true }),
            bodyGap: 8,
            copyText: markdown,
            copyTitle: "Copied Antigravity status",
        });
    }

    ctx.AddDialog({
        id: "status",
        title: "Antigravity Status",
        size: "large",
        render: renderStatusDialog,
    });

    ctx.AddDialog({
        id: "status.verbose",
        title: "Antigravity Status (Verbose)",
        size: "x-large",
        render: renderStatusDialog,
    });

    function renderQuotaDialog(_view, props) {
        const data = helpers.isRecord(props.data) ? props.data : {};
        const text = typeof data.text === "string" ? data.text : "";
        return renderTextDialog({
            keyPrefix: "agy-quota",
            heading: "Antigravity Quota",
            description: "Remaining Antigravity model quota",
            body: ui.code({ content: text, language: "text", wrap: true }),
            copyText: text,
            copyTitle: "Copied Antigravity quota",
        });
    }

    ctx.AddDialog({
        id: "quota",
        title: "Antigravity Quota",
        size: "large",
        render: renderQuotaDialog,
    });

    /** Adapts `Server.OnEvent(...).Connect(...)` to the shared `{ on }` RPC event source. */
    function rpcEventSource() {
        return {
            on: (type, handler) => {
                const connection = Server.OnEvent(type).Connect((event) => handler(event));
                return () => {
                    const disconnect = connection && connection.Disconnect;
                    if (typeof disconnect === "function") disconnect.call(connection);
                };
            },
        };
    }

    const stopRpcEvents = helpers.subscribeAgyRpcEvents(rpcEventSource(), {
        onSettingsChanged: (event) => {
            if (disposed) return;
            applySnapshot(event);
            fire();
        },
        onQuotaUpdated: (payload) => {
            if (disposed) return;
            applyQuota(state.quotaSessionId, payload.entries, payload.text, payload.updatedAt);
        },
        onStateChanged: (nextBlock) => {
            if (disposed) return;
            const next = applyBlock(nextBlock);
            const notice = next ? next.notice : undefined;
            if (!notice) return;
            if (notice.transition === "blocked") {
                if (nextBlock.kind === "tos_disabled") Toast.Error(notice.title, notice.message);
                else Toast.Info(notice.title, notice.message);
                return;
            }
            Toast.Success(notice.title, notice.message);
            void refreshQuota(true);
        },
        onSessionReset: (payload) => {
            if (disposed) return;
            const resetSessionId = typeof payload.sessionID === "string" ? payload.sessionID : "";
            const session = routedSession();
            const routedId = session ? session.id : "";
            const targetsRouted = resetSessionId === "" || resetSessionId === routedId;
            const targetsCached = resetSessionId !== "" && resetSessionId === state.quotaSessionId;
            if (!targetsRouted && !targetsCached) return;
            const cleared = helpers.nextBlockAlertState(
                { block: state.block, alert: state.alert },
                { kind: "session_reset" },
                System.Now(),
            );
            state.block = cleared.block;
            state.alert = cleared.alert;
            state.quotaEntries = [];
            state.quotaText = "";
            state.quotaUpdatedAt = 0;
            state.quotaLoading = false;
            fire();
            Toast.Info("Antigravity", "ACP session reset.");
            if (session && targetsRouted && !cleared.wasBlocked) void refreshQuota(true);
        },
    });

    Server.Connected.Connect((connected) => {
        const wasConnected = state.connected;
        state.connected = connected === true;
        fire();
        if (!wasConnected && state.connected && !disposed) {
            void loadSettings();
            if (!helpers.isBlockActive(state.block, System.Now())) void refreshQuota(false);
        }
    });

    Sessions.RoutedChanged.Connect(() => {
        if (disposed) return;
        fire();
        void refreshQuota(false);
    });

    void loadSettings();
    void refreshQuota(false);

    trackTask(
        task.spawn(async () => {
            while (!disposed) {
                await task.wait(QUOTA_REFRESH_SECONDS);
                if (disposed) return;
                if (state.connected !== true) continue;
                if (helpers.isBlockActive(state.block, System.Now())) continue;
                await refreshQuota(false);
            }
        }),
    );

    const cancelAutoUpdateCheck = helpers.scheduleAutoUpdateCheck(
        {
            shouldCheck: () => {
                const prefs = updatePrefs.Get();
                const effectivePrefs = state.snapshot
                    ? {
                          autoCheck: state.snapshot.effective.updates.autoCheck !== false,
                          lastCheckedAt: prefs ? prefs.lastCheckedAt : 0,
                      }
                    : prefs;
                return helpers.shouldRunAutoUpdateCheck(
                    effectivePrefs,
                    System.Now(),
                    helpers.UPDATE_CHECK_INTERVAL_MS,
                );
            },
            run: () => {
                void runCheckForUpdates(false);
            },
            isDisposed: () => disposed,
        },
        {
            delayMs: helpers.AUTO_UPDATE_DELAY_MS,
            schedule: (run, delayMs) => {
                const handle = task.delay(delayMs / 1000, run);
                return () => {
                    if (handle && typeof handle.cancel === "function") handle.cancel();
                };
            },
        },
    );

    ctx.Disposing.Connect(() => {
        disposed = true;
        settingsRetryHandle = cancelRetry(settingsRetryHandle);
        quotaRetryHandle = cancelRetry(quotaRetryHandle);
        cancelAutoUpdateCheck();
        stopRpcEvents();
        for (let i = 0; i < tasks.length; i += 1) tasks[i].cancel();
        tasks.length = 0;
    });
});

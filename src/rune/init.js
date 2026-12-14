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
const QUOTA_REFRESH_SECONDS = 5 * 60;
const AUTO_UPDATE_DELAY_SECONDS = 1.5;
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
    const Plugins = ctx.GetService("Plugins");
    const Popover = ctx.GetService("Popover");

    const changed = ctx.CreateSignal();
    const portEditor = ctx.CreateEditor("");
    const tokenEditor = ctx.CreateEditor("");
    const updatePrefs = Store.Value("update-prefs", { autoCheck: true, lastCheckedAt: 0 });

    let disposed = false;
    let lastLoadedPort = -1;
    const tasks = [];
    const connections = [];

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

    /**
     * Calls one `agy-client` RPC method and returns its unwrapped output.
     * Uses `Server.RpcAsync` when the host has it, else the same route over `RequestAsync`.
     */
    async function callAgyRpc(method, input, directory) {
        let response;
        if (typeof Server.RpcAsync === "function") {
            response = await Server.RpcAsync(RPC_ID, method, input || {}, directory ? { directory: directory } : undefined);
        } else {
            let requestPath = "/api/rpc/" + RPC_ID + "/" + method;
            if (directory) requestPath += "?location%5Bdirectory%5D=" + Server.EncodeUri(directory);
            response = await Server.RequestAsync("POST", requestPath, { input: input || {} });
        }
        if (disposed) return undefined;
        return helpers.unwrapRpcPayload(method, response);
    }

    function parseStatusResponse(raw) {
        const record = helpers.isRecord(raw) ? raw : {};
        const summary = typeof record.summary === "string" ? record.summary.trim() : "";
        const markdown = typeof record.markdown === "string" && record.markdown.trim() !== "" ? record.markdown : undefined;
        const block = helpers.parseBlockState(record.block);
        const result = { summary: summary !== "" ? summary : "No Antigravity status summary returned." };
        if (markdown !== undefined) result.markdown = markdown;
        if (block !== undefined) result.block = block;
        return result;
    }

    function applyBlock(block) {
        if (!block) return;
        state.block = block;
        if (block.kind === "none") {
            state.alert = "";
        } else if (typeof block.message === "string" && block.message !== "") {
            state.alert = block.message;
        }
        fire();
    }

    function applyQuota(sessionId, entries, text, updatedAt) {
        state.quotaSessionId = sessionId;
        state.quotaEntries = entries;
        state.quotaText = text;
        state.quotaUpdatedAt = updatedAt;
        state.block = { kind: "none" };
        state.alert = "";
        fire();
    }

    function applySnapshot(snapshot) {
        state.snapshot = snapshot;
        syncAutoCheckPref(snapshot);
        state.settingsError = "";
        if (snapshot && snapshot.requiresRefresh !== undefined) state.needsRefresh = snapshot.requiresRefresh === true;
        applySnapshotDrafts();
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

    async function loadSettings() {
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
            state.settingsError = helpers.formatSettingsError(err);
        }
        state.loading = false;
        fire();
    }

    async function mutateSettings(patch, successMessage) {
        if (disposed || state.saving) return false;
        state.saving = true;
        state.settingsError = "";
        fire();
        let saved = false;
        try {
            const result = helpers.parseSettingsChangedEvent(await callAgyRpc("updateSettings", patch, undefined));
            if (disposed) return false;
            if (result) {
                state.snapshot = result;
                syncAutoCheckPref(result);
                state.needsRefresh = result.requiresRefresh === true;
                applySnapshotDrafts();
            }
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
        state.saving = true;
        fire();
        try {
            const result = helpers.parseSettingsChangedEvent(await callAgyRpc("resetSettings", {}, undefined));
            if (disposed) return;
            if (result) {
                state.snapshot = result;
                syncAutoCheckPref(result);
                state.needsRefresh = result.requiresRefresh === true;
                applySnapshotDrafts();
            }
            Toast.Success("Antigravity", "Settings reset to defaults.");
        } catch (err) {
            if (disposed) return;
            state.settingsError = helpers.formatSettingsError(err);
            Toast.Error("Antigravity", state.settingsError);
        }
        state.saving = false;
        fire();
    }

    async function runStatus(verbose) {
        const session = routedSession();
        const input = {};
        if (session) input.sessionID = session.id;
        if (verbose) input.verbose = true;
        const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
        try {
            const result = parseStatusResponse(await callAgyRpc("status", input, sessionDirectory(session)));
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
            const raw = await callAgyRpc("quota", {}, sessionDirectory(session));
            if (disposed) return;
            const record = helpers.isRecord(raw) ? raw : {};
            const entries = helpers.parseQuotaEntries(record.entries);
            const text = typeof record.text === "string" ? record.text : "";
            const now = System.Now();
            applyQuota(session ? session.id : "", entries, text, now);
            Dialog.Open("quota", { text: helpers.formatQuotaDialogMessage(entries, text, now) });
        } catch (err) {
            if (disposed) return;
            applyBlock(helpers.extractRpcError(err));
            Toast.Error("Antigravity Quota", helpers.formatRpcError(err));
        }
        state.quotaLoading = false;
        fire();
    }

    async function refreshQuota(showErrors) {
        const session = routedSession();
        if (!session) return;
        if (helpers.isBlockActive(state.block, System.Now())) return;
        state.quotaLoading = true;
        state.quotaSessionId = session.id;
        fire();
        try {
            const raw = await callAgyRpc("quota", {}, sessionDirectory(session));
            if (disposed) return;
            const record = helpers.isRecord(raw) ? raw : {};
            const entries = helpers.parseQuotaEntries(record.entries);
            const text = typeof record.text === "string" ? record.text : "";
            applyQuota(session.id, entries, text, System.Now());
        } catch (err) {
            if (disposed) return;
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

    function setUpdateStatus(status) {
        state.updateStatus = status;
        fire();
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

    async function installPluginUpdate(target) {
        if (disposed || state.updateStatus === "updating") return;
        setUpdateStatus("updating");
        let loadingToast;
        if (typeof Toast.Show === "function") {
            loadingToast = Toast.Show({
                title: "Updating opencode-agy-client",
                description: "Downloading and installing update...",
                variant: "loading",
                persistent: true,
            });
        } else {
            Toast.Info("Updating opencode-agy-client", "Downloading and installing update...");
        }
        try {
            const updated = await Plugins.UpdateAsync([target]);
            if (disposed) return;
            if (updated === true) {
                state.updateAvailable = false;
                Toast.Success(
                    "Antigravity Updated",
                    "opencode-agy-client updated. Reload or restart OpenCode Rune if needed for Rune plugin changes.",
                );
            } else {
                Toast.Error("Antigravity Updates", "The update did not install. Check the server's plugin list and try again.");
            }
        } catch (err) {
            if (!disposed) Toast.Error("Antigravity Updates", helpers.formatRpcError(err));
        } finally {
            if (loadingToast && typeof loadingToast.Dismiss === "function") loadingToast.Dismiss();
            setUpdateStatus("idle");
        }
    }

    async function performUpdateCheck(manual) {
        const directory = sessionDirectory(routedSession());
        const listed = await Plugins.ListAsync(directory);
        if (disposed) return;
        const install = helpers.findAgyPluginInfo(listed);
        if (install.kind === "not_found") {
            if (manual) Toast.Info("Antigravity Updates", "opencode-agy-client was not found in the server's plugin list.");
            return;
        }
        if (install.kind === "local") {
            if (manual) Toast.Info("Antigravity Updates", helpers.formatLocalInstallMessage(install.path));
            return;
        }
        if (install.kind !== "package") {
            if (manual) {
                Toast.Info(
                    "Antigravity Updates",
                    "opencode-agy-client is installed from " + (install.sourceType || "another source") + "; manage updates for that source.",
                );
            }
            return;
        }

        const checked = await Plugins.CheckUpdatesAsync(install.target);
        if (disposed) return;
        const checkedInfo = helpers.findAgyPluginInfo(checked);
        const current = checkedInfo.kind === "package" ? checkedInfo : install;
        state.updateAvailable = current.outdated === true;
        fire();
        recordLastCheckedAt(System.Now());

        if (current.outdated !== true) {
            if (manual) Toast.Info("Antigravity Updates", helpers.formatUpToDateMessage(current.version));
            return;
        }

        if (!manual) {
            if (typeof Toast.Show === "function") {
                Toast.Show({
                    title: "Antigravity Update Available",
                    description: helpers.formatUpdateAvailableMessage(current.version),
                    variant: "default",
                    duration: 10,
                    actions: [
                        {
                            label: "Install update",
                            variant: "primary",
                            run: () => {
                                void installPluginUpdate(current.target);
                            },
                        },
                    ],
                });
            } else {
                Toast.Info("Antigravity Update Available", helpers.formatUpdateAvailableHintMessage(current.version));
            }
            return;
        }

        const confirmed = await Dialog.ConfirmAsync({
            title: "Antigravity Update Available",
            body:
                helpers.formatUpdateAvailableMessage(current.version) +
                " OpenCode will download the update and reload the plugin.",
            confirmLabel: "Install update",
            cancelLabel: "Later",
        });
        if (!confirmed || disposed) return;

        await installPluginUpdate(current.target);
    }

    async function runCheckForUpdates(manual) {
        if (disposed || state.updateStatus !== "idle") return;
        setUpdateStatus("checking");
        try {
            await performUpdateCheck(manual);
        } catch (err) {
            if (!disposed) Toast.Error("Antigravity Updates", helpers.formatRpcError(err));
        }
        setUpdateStatus("idle");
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

    function renderSwitch(view, key, label, checked, disabled, onToggle) {
        return ui.switch({
            key: key,
            label: label,
            checked: checked,
            disabled: disabled,
            onChange: view.Handler((event) => {
                onToggle(event.checked === true);
            }),
        });
    }

    function renderMcpRow(view, row, scope, onMode) {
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
                onPress: view.Handler(() => {
                    onMode(row.name, "default");
                }),
            }));
        }
        return ui.settingsRow({ key: rowKey, title: row.name, description: row.description }, ui.select({
            key: rowKey + "-mode",
            label: row.name + " (" + scopeLabel + ")",
            options: helpers.MCP_ACCESS_SELECT_OPTIONS,
            value: row.mode,
            disabled: state.saving || (!row.eligible && row.mode === "default"),
            onChange: view.Handler((event) => {
                onMode(row.name, event.value);
            }),
        }));
    }

    function renderNoticeSection(view) {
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
                              onPress: view.Handler(() => {
                                  void runRefresh();
                              }),
                          })
                        : undefined,
                ),
            );
        }
        if (rows.length === 0) return undefined;
        return ui.settingsList({ key: "agy-notice", title: "Notice" }, rows);
    }

    function renderDesktopTuiSection(view) {
        const effective = state.snapshot.effective;
        const saving = state.saving;
        return ui.col({ key: "agy-section-desktop-tui", w: "full", gap: 8 }, [
            ui.settingsList({ title: "Desktop & TUI" }, [
                ui.settingsRow(
                    {
                        id: "agy-gui-quota-pill",
                        title: "Desktop quota pill",
                        description: "Show the Antigravity quota and status pill above the composer in OpenCode Desktop.",
                    },
                    renderSwitch(view, "agy-gui-quota-pill-switch", "Desktop quota pill", effective.gui.quotaPill, saving, (next) => {
                        void mutateSettings({ gui: { quotaPill: next } });
                    }),
                ),
                ui.settingsRow(
                    {
                        id: "agy-gui-commands",
                        title: "Desktop command palette actions",
                        description:
                            "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette.",
                    },
                    renderSwitch(
                        view,
                        "agy-gui-commands-switch",
                        "Desktop command palette actions",
                        effective.gui.commands,
                        saving,
                        (next) => {
                            void mutateSettings({ gui: { commands: next } });
                        },
                    ),
                ),
                ui.settingsRow(
                    {
                        id: "agy-tui-quota-indicator",
                        title: "TUI quota badge",
                        description:
                            "Show the Antigravity quota badge in the TUI prompt footer (Auto hides when opencode-quota is active).",
                    },
                    ui.select({
                        key: "agy-tui-quota-indicator-select",
                        label: "TUI quota badge",
                        options: helpers.TUI_QUOTA_INDICATOR_OPTIONS,
                        value: helpers.quotaIndicatorToSelectValue(effective.tui.quotaIndicator),
                        disabled: saving,
                        onChange: view.Handler((event) => {
                            void mutateSettings({
                                tui: { quotaIndicator: helpers.selectValueToQuotaIndicator(event.value) },
                            });
                        }),
                    }),
                ),
                ui.settingsRow(
                    {
                        id: "agy-tui-sidebar",
                        title: "TUI sidebar quota panel",
                        description: "Show Antigravity quota groups and alerts in the TUI sidebar.",
                    },
                    renderSwitch(
                        view,
                        "agy-tui-sidebar-switch",
                        "TUI sidebar quota panel",
                        effective.tui.sidebar,
                        saving,
                        (next) => {
                            void mutateSettings({ tui: { sidebar: next } });
                        },
                    ),
                ),
                ui.settingsRow(
                    {
                        id: "agy-tui-commands",
                        title: "TUI command palette actions",
                        description: "Register Antigravity commands in the TUI command palette.",
                    },
                    renderSwitch(
                        view,
                        "agy-tui-commands-switch",
                        "TUI command palette actions",
                        effective.tui.commands,
                        saving,
                        (next) => {
                            void mutateSettings({ tui: { commands: next } });
                        },
                    ),
                ),
            ]),
            ui.text("UI changes apply immediately without restarting active sessions.", {
                size: 12,
                color: "text-weak",
                wrap: true,
                px: 2,
            }),
        ]);
    }

    function renderUpdatesSection(view) {
        const effective = state.snapshot.effective;
        const saving = state.saving;
        return ui.settingsList({ key: "agy-section-updates", title: "Updates" }, [
            ui.settingsRow(
                {
                    id: "agy-updates-auto-check",
                    title: "Automatic update checks",
                    description: "Check for opencode-agy-client npm package updates every 24 hours.",
                },
                renderSwitch(
                    view,
                    "agy-updates-auto-check-switch",
                    "Automatic update checks",
                    effective.updates.autoCheck,
                    saving,
                    (next) => {
                        void mutateSettings({ updates: { autoCheck: next } });
                    },
                ),
            ),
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
                    disabled: saving && state.updateStatus === "idle",
                    onPress: view.Handler(() => {
                        void runCheckForUpdates(true);
                    }),
                }),
            ),
        ]);
    }

    function renderBridgesSection(view) {
        const effective = state.snapshot.effective;
        const saving = state.saving;
        return ui.col({ key: "agy-section-bridges", w: "full", gap: 8 }, [
            ui.settingsList({ title: "Bridges & Authentication" }, [
                ui.settingsRow(
                    {
                        id: "agy-bridge-code-mode",
                        title: "Code Mode bridge",
                        description: "Expose the read-only Code Mode MCP server (code) to Antigravity sessions.",
                    },
                    renderSwitch(
                        view,
                        "agy-bridge-code-mode-switch",
                        "Code Mode bridge",
                        effective.codeMode.enabled,
                        saving,
                        (next) => {
                            void mutateSettings({ codeMode: { enabled: next } });
                        },
                    ),
                ),
                ui.settingsRow(
                    {
                        id: "agy-bridge-skills",
                        title: "Skills bridge",
                        description: "Expose the read-only opencode-skill MCP server for OpenCode skills.",
                    },
                    renderSwitch(
                        view,
                        "agy-bridge-skills-switch",
                        "Skills bridge",
                        effective.skills,
                        saving,
                        (next) => {
                            void mutateSettings({ skills: next });
                        },
                    ),
                ),
                ui.settingsRow(
                    {
                        id: "agy-bridge-worktrees",
                        title: "Worktrees bridge",
                        description: "Expose the opencode-worktree MCP server for git worktree management.",
                    },
                    renderSwitch(
                        view,
                        "agy-bridge-worktrees-switch",
                        "Worktrees bridge",
                        effective.worktrees,
                        saving,
                        (next) => {
                            void mutateSettings({ worktrees: next });
                        },
                    ),
                ),
                ui.settingsRow(
                    {
                        id: "agy-bridge-auth-method",
                        title: "Fallback authentication method",
                        description: "Authentication method passed to agy acp when no explicit account login is configured.",
                    },
                    ui.select({
                        key: "agy-bridge-auth-method-select",
                        label: "Fallback authentication method",
                        options: helpers.AUTH_METHOD_OPTIONS,
                        value: effective.authMethod,
                        disabled: saving,
                        onChange: view.Handler((event) => {
                            void mutateSettings({ authMethod: event.value });
                        }),
                    }),
                ),
            ]),
            ui.text(
                "Bridge and authentication changes apply to new ACP sessions. Run /agy-refresh for active sessions.",
                { size: 12, color: "text-weak", wrap: true, px: 2 },
            ),
        ]);
    }

    function renderCodeModeSection(view) {
        const snapshot = state.snapshot;
        const effective = snapshot.effective;
        const rows = helpers.buildMcpServerRows(
            snapshot.availableMcpServers,
            effective.codeMode.mcpAllow,
            effective.codeMode.mcpDeny,
            "codeMode",
        );
        const listRows = [];
        if (rows.length === 0) {
            listRows.push(
                ui.settingsRow({
                    id: "agy-codemode-mcp",
                    title: "No OpenCode MCP servers detected",
                    description: "Add MCP servers in opencode.jsonc to allowlist or denylist them for Code Mode.",
                }),
            );
        } else {
            listRows.push(
                ui.settingsRow({
                    id: "agy-codemode-mcp",
                    title: "Code Mode MCP allowlist & denylist",
                    description: "Select Allow, Deny, or Default for each OpenCode MCP server.",
                }),
            );
            for (let i = 0; i < rows.length; i += 1) {
                listRows.push(
                    renderMcpRow(view, rows[i], "codeMode", (serverName, mode) => {
                        const updated = helpers.applyMcpServerMode(
                            effective.codeMode.mcpAllow,
                            effective.codeMode.mcpDeny,
                            serverName,
                            mode,
                        );
                        void mutateSettings({ codeMode: { mcpAllow: updated.allow, mcpDeny: updated.deny } });
                    }),
                );
            }
        }
        return ui.col({ key: "agy-section-code-mode", w: "full", gap: 8 }, [
            ui.settingsList({ title: "Code Mode MCP Access" }, listRows),
            ui.text(CODE_MODE_FOOTER, { size: 12, color: "text-weak", wrap: true, px: 2 }),
        ]);
    }

    function renderForwardSection(view) {
        const snapshot = state.snapshot;
        const effective = snapshot.effective;
        const rows = helpers.buildMcpServerRows(
            snapshot.availableMcpServers,
            effective.mcpForward.allow,
            effective.mcpForward.deny,
            "mcpForward",
        );
        const listRows = [
            ui.settingsRow(
                {
                    id: "agy-mcp-forward-enabled",
                    title: "Enable MCP forwarding",
                    description: "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions.",
                },
                renderSwitch(
                    view,
                    "agy-mcp-forward-enabled-switch",
                    "Enable MCP forwarding",
                    effective.mcpForward.enabled,
                    state.saving,
                    (next) => {
                        void mutateSettings({ mcpForward: { enabled: next } });
                    },
                ),
            ),
        ];
        if (rows.length === 0) {
            listRows.push(
                ui.settingsRow({
                    key: "agy-mcp-forward-empty",
                    title: "No OpenCode MCP servers detected",
                    description: "Add MCP servers in opencode.jsonc to configure forwarding allow/deny lists.",
                }),
            );
        } else {
            for (let i = 0; i < rows.length; i += 1) {
                listRows.push(
                    renderMcpRow(view, rows[i], "mcpForward", (serverName, mode) => {
                        const updated = helpers.applyMcpServerMode(
                            effective.mcpForward.allow,
                            effective.mcpForward.deny,
                            serverName,
                            mode,
                        );
                        void mutateSettings({ mcpForward: { allow: updated.allow, deny: updated.deny } });
                    }),
                );
            }
        }
        return ui.col({ key: "agy-section-forward", w: "full", gap: 8 }, [
            ui.settingsList({ title: "ACP MCP Forwarding" }, listRows),
            ui.text(FORWARD_FOOTER, { size: 12, color: "text-weak", wrap: true, px: 2 }),
        ]);
    }

    function renderValidationText(message) {
        return ui.text(message, { size: 12, color: "status-danger", wrap: true });
    }

    function renderPortControl(view) {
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
                onSubmit: view.Handler(() => {
                    void saveQuotaBridgePort();
                }),
            }),
            ui.button({
                key: "agy-quota-bridge-port-save",
                text: "Save",
                variant: "contrast",
                size: "small",
                disabled: state.saving || !portCheck.ok,
                onPress: view.Handler(() => {
                    void saveQuotaBridgePort();
                }),
            }),
        ]);
        if (!invalid) return controls;
        return ui.col({ key: "agy-quota-bridge-port-controls", w: "full", gap: 4 }, [
            controls,
            renderValidationText(portCheck.message),
        ]);
    }

    function renderTokenControl(view) {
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
                onSubmit: view.Handler(() => {
                    void saveQuotaBridgeToken();
                }),
            }),
            ui.button({
                key: "agy-quota-bridge-token-save",
                text: "Save",
                variant: "contrast",
                size: "small",
                disabled: state.saving || !tokenCheck.ok,
                onPress: view.Handler(() => {
                    void saveQuotaBridgeToken();
                }),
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
                    onPress: view.Handler(() => {
                        void clearQuotaBridgeToken();
                    }),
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

    function renderQuotaBridgeSection(view) {
        const snapshot = state.snapshot;
        const effective = snapshot.effective;
        return ui.col({ key: "agy-section-quota-bridge", w: "full", gap: 8 }, [
            ui.settingsList({ title: "Quota Bridge" }, [
                ui.settingsRow(
                    {
                        id: "agy-quota-bridge-enabled",
                        title: "Enable local quota bridge",
                        description: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota.",
                    },
                    renderSwitch(
                        view,
                        "agy-quota-bridge-enabled-switch",
                        "Enable local quota bridge",
                        effective.quotaBridge.enabled,
                        state.saving,
                        (next) => {
                            void mutateSettings(
                                { quotaBridge: { enabled: next } },
                                next ? "Local quota bridge enabled." : "Local quota bridge disabled.",
                            );
                        },
                    ),
                ),
                ui.settingsRow(
                    {
                        id: "agy-quota-bridge-port",
                        title: "Quota bridge port",
                        description: helpers.describeQuotaBridgePort(snapshot.quotaBridgePort),
                    },
                    renderPortControl(view),
                ),
                ui.settingsRow(
                    {
                        id: "agy-quota-bridge-token",
                        title: "Quota bridge access token",
                        description: helpers.describeQuotaBridgeToken(snapshot.quotaBridgeToken),
                    },
                    renderTokenControl(view),
                ),
            ]),
            ui.text("Quota bridge changes apply immediately without restarting active sessions.", {
                size: 12,
                color: "text-weak",
                wrap: true,
                px: 2,
            }),
        ]);
    }

    function renderResetSection(view) {
        const overrideCount = helpers.countSettingsOverrides(state.snapshot.overrides);
        return ui.settingsList({ key: "agy-section-reset", title: "Reset" }, [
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
                    onPress: view.Handler(() => {
                        void resetAllSettings();
                    }),
                }),
            ),
        ]);
    }

    function settingsVersion() {
        const snapshot = state.snapshot;
        return [
            changed.Version(),
            state.loading ? "loading" : "loaded",
            state.saving ? "saving" : "idle",
            state.settingsError,
            state.needsRefresh ? "refresh" : "steady",
            snapshot ? String(snapshot.updatedAt) : "none",
            String(portEditor.Version()),
            String(tokenEditor.Version()),
            state.updateStatus,
            state.updateAvailable ? "update" : "current",
        ].join("|");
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
                        onPress: view.Handler(() => {
                            void loadSettings();
                        }),
                    }),
                ]);
            }

            const sections = [];
            const notice = renderNoticeSection(view);
            if (notice) sections.push(notice);
            sections.push(renderDesktopTuiSection(view));
            sections.push(renderUpdatesSection(view));
            sections.push(renderBridgesSection(view));
            sections.push(renderCodeModeSection(view));
            sections.push(renderForwardSection(view));
            sections.push(renderQuotaBridgeSection(view));
            sections.push(renderResetSection(view));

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
                    onPress: view.Handler(() => {
                        void loadSettings();
                    }),
                }),
            ]);
        });
    }

    ctx.AddSettingsPage({
        id: "antigravity",
        title: "Antigravity",
        description: "Antigravity bridges, MCP access, and local quota bridge",
        icon: "antigravity",
        entries: helpers.AGY_SETTINGS_SEARCH_ENTRIES,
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
            typeof row.percent === "number" && typeof ui.progressCircle === "function"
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
            if (row.id === "alert" && typeof row.detail === "string" && row.detail !== "" && typeof ui.badge === "function") {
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

    function renderPillActionRow(view, row) {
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
                onPress: view.Handler(() => {
                    if (Popover && typeof Popover.Close === "function") Popover.Close();
                    row.run();
                }),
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
                for (const row of actionRows) children.push(renderPillActionRow(view, row));
                return ui.col({ key: "agy-pill-menu", w: "full", gap: 1, pad: 6 }, children);
            });
        },
    });

    ctx.AddCommand({
        id: "status",
        title: "Antigravity: Show status",
        description: "Show Antigravity ACP bridge and session status",
        keywords: "antigravity agy acp status",
        group: "Antigravity",
        enabled: () => isCommandsEnabled(),
        run: () => {
            void runStatus(false);
        },
    });

    ctx.AddCommand({
        id: "status.verbose",
        title: "Antigravity: Show verbose status",
        description: "Show detailed Antigravity ACP diagnostics and session state",
        keywords: "antigravity agy acp status verbose diagnostics",
        group: "Antigravity",
        enabled: () => isCommandsEnabled(),
        run: () => {
            void runStatus(true);
        },
    });

    ctx.AddCommand({
        id: "quota",
        title: "Antigravity: Show quota",
        description: "Fetch and display remaining Antigravity model quota",
        keywords: "antigravity agy quota usage limits",
        group: "Antigravity",
        enabled: () => isCommandsEnabled(),
        run: () => {
            void runQuota();
        },
    });

    ctx.AddCommand({
        id: "refresh",
        title: "Antigravity: Refresh ACP session",
        description: "Drop the active Antigravity ACP process while preserving OpenCode chat history",
        keywords: "antigravity agy acp refresh reset restart",
        group: "Antigravity",
        enabled: () => isCommandsEnabled(),
        run: () => {
            void runRefresh();
        },
    });

    ctx.AddCommand({
        id: "update.check",
        title: "Antigravity: Check for updates",
        description: "Check for opencode-agy-client updates and install if available",
        keywords: "antigravity agy update upgrade version check",
        group: "Antigravity",
        enabled: () => isCommandsEnabled(),
        run: () => {
            void runCheckForUpdates(true);
        },
    });

    ctx.AddCommand({
        id: "update.auto",
        title: "Antigravity: Toggle automatic update checks",
        description: "Toggle automatic 24-hour update checks for opencode-agy-client",
        keywords: "antigravity agy update auto check toggle",
        group: "Antigravity",
        enabled: () => isCommandsEnabled(),
        run: () => {
            void toggleAutoUpdateCheck();
        },
    });

    function copyDialogText(text, title) {
        try {
            System.CopyText(text);
        } catch (err) {
            Toast.Error(title, helpers.formatRpcError(err));
            return;
        }
        Toast.Info(title);
    }

    function renderStatusDialog(view, props) {
        const data = helpers.isRecord(props.data) ? props.data : {};
        const markdown = typeof data.markdown === "string" ? data.markdown : "";
        const heading = typeof data.title === "string" && data.title !== "" ? data.title : "Antigravity Status";
        return ui.col({ key: "agy-status-dialog", w: "full", h: "full", gap: 12 }, [
            ui.dialogHeader({ title: heading, description: "Antigravity ACP bridge and session status" }),
            ui.col(
                {
                    key: "agy-status-dialog-body",
                    w: "full",
                    grow: 1,
                    minH: 0,
                    scrollY: true,
                    gap: 8,
                    px: 16,
                    py: 4,
                },
                [ui.markdown({ source: markdown, size: 13, lineHeight: 20, selectable: true })],
            ),
            ui.row({ key: "agy-status-dialog-actions", w: "full", gap: 8, justify: "end", px: 16, pt: 4, pb: 16 }, [
                ui.button({
                    key: "agy-status-dialog-copy",
                    text: "Copy",
                    icon: "copy",
                    variant: "neutral",
                    size: "small",
                    onPress: view.Handler(() => {
                        copyDialogText(markdown, "Copied Antigravity status");
                    }),
                }),
                ui.button({
                    key: "agy-status-dialog-close",
                    text: "Close",
                    variant: "contrast",
                    size: "small",
                    onPress: view.Handler(() => {
                        Dialog.Close();
                    }),
                }),
            ]),
        ]);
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

    ctx.AddDialog({
        id: "quota",
        title: "Antigravity Quota",
        size: "large",
        render: (view, props) => {
            const data = helpers.isRecord(props.data) ? props.data : {};
            const text = typeof data.text === "string" ? data.text : "";
            const body =
                typeof ui.code === "function"
                    ? ui.code({ content: text, language: "text", wrap: true })
                    : ui.text(text, { size: 12, lineHeight: 18, mono: true, wrap: true, selectable: true });
            return ui.col({ key: "agy-quota-dialog", w: "full", h: "full", gap: 12 }, [
                ui.dialogHeader({ title: "Antigravity Quota", description: "Remaining Antigravity model quota" }),
                ui.col({ key: "agy-quota-dialog-body", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, py: 4 }, [
                    body,
                ]),
                ui.row({ key: "agy-quota-dialog-actions", w: "full", gap: 8, justify: "end", px: 16, pt: 4, pb: 16 }, [
                    ui.button({
                        key: "agy-quota-dialog-copy",
                        text: "Copy",
                        icon: "copy",
                        variant: "neutral",
                        size: "small",
                        onPress: view.Handler(() => {
                            copyDialogText(text, "Copied Antigravity quota");
                        }),
                    }),
                    ui.button({
                        key: "agy-quota-dialog-close",
                        text: "Close",
                        variant: "contrast",
                        size: "small",
                        onPress: view.Handler(() => {
                            Dialog.Close();
                        }),
                    }),
                ]),
            ]);
        },
    });

    connections.push(
        Server.OnEvent(helpers.AGY_RPC_EVENT_TYPES.settingsChanged).Connect((event) => {
            if (disposed) return;
            const parsed = helpers.parseSettingsChangedEvent(event.data);
            if (!parsed) return;
            applySnapshot(parsed);
            fire();
        }),
    );

    connections.push(
        Server.OnEvent(helpers.AGY_RPC_EVENT_TYPES.quotaUpdated).Connect((event) => {
            if (disposed) return;
            const payload = helpers.isRecord(event.data) ? event.data : undefined;
            if (!payload || !Array.isArray(payload.entries)) return;
            const updatedAt =
                typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) && payload.updatedAt > 0
                    ? payload.updatedAt
                    : System.Now();
            applyQuota(
                state.quotaSessionId,
                helpers.parseQuotaEntries(payload.entries),
                typeof payload.text === "string" ? payload.text : "",
                updatedAt,
            );
        }),
    );

    connections.push(
        Server.OnEvent(helpers.AGY_RPC_EVENT_TYPES.stateChanged).Connect((event) => {
            if (disposed) return;
            const now = System.Now();
            const nextBlock = helpers.parseBlockState(event.data);
            if (!nextBlock) return;
            const prevBlock = state.block;
            applyBlock(nextBlock);
            const notice = helpers.formatBlockTransitionNotice(prevBlock, nextBlock, now);
            if (!notice) return;
            if (notice.transition === "blocked") {
                if (nextBlock.kind === "tos_disabled") Toast.Error(notice.title, notice.message);
                else Toast.Info(notice.title, notice.message);
                return;
            }
            Toast.Success(notice.title, notice.message);
            void refreshQuota(true);
        }),
    );

    connections.push(
        Server.OnEvent(helpers.AGY_RPC_EVENT_TYPES.sessionReset).Connect((event) => {
            if (disposed) return;
            const payload = helpers.isRecord(event.data) ? event.data : {};
            const resetSessionId = typeof payload.sessionID === "string" ? payload.sessionID.trim() : "";
            const session = routedSession();
            const routedId = session ? session.id : "";
            const targetsRouted = resetSessionId === "" || resetSessionId === routedId;
            const targetsCached = resetSessionId !== "" && resetSessionId === state.quotaSessionId;
            if (!targetsRouted && !targetsCached) return;
            const blocked = helpers.isBlockActive(state.block, System.Now());
            state.quotaEntries = [];
            state.quotaText = "";
            state.quotaUpdatedAt = 0;
            state.quotaLoading = false;
            if (!blocked) state.alert = "";
            fire();
            Toast.Info("Antigravity", "ACP session reset.");
            if (session && targetsRouted && !blocked) void refreshQuota(true);
        }),
    );

    connections.push(
        Server.Connected.Connect((connected) => {
            const wasConnected = state.connected;
            state.connected = connected === true;
            fire();
            if (!wasConnected && state.connected && !disposed) {
                void loadSettings();
                if (!helpers.isBlockActive(state.block, System.Now())) void refreshQuota(true);
            }
        }),
    );

    connections.push(
        Sessions.RoutedChanged.Connect(() => {
            if (disposed) return;
            fire();
            void refreshQuota(false);
        }),
    );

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

    trackTask(
        task.delay(AUTO_UPDATE_DELAY_SECONDS, () => {
            if (disposed) return;
            const prefs = updatePrefs.Get();
            const effectivePrefs = state.snapshot
                ? {
                      autoCheck: state.snapshot.effective.updates.autoCheck !== false,
                      lastCheckedAt: prefs ? prefs.lastCheckedAt : 0,
                  }
                : prefs;
            if (!helpers.shouldRunAutoUpdateCheck(effectivePrefs, System.Now(), helpers.UPDATE_CHECK_INTERVAL_MS)) return;
            void runCheckForUpdates(false);
        }),
    );

    ctx.Disposing.Connect(() => {
        disposed = true;
        for (let i = 0; i < tasks.length; i += 1) {
            const handle = tasks[i];
            if (handle && typeof handle.cancel === "function") handle.cancel();
        }
        tasks.length = 0;
        for (let i = 0; i < connections.length; i += 1) {
            const connection = connections[i];
            if (connection && typeof connection.Disconnect === "function") connection.Disconnect();
        }
        connections.length = 0;
    });
});

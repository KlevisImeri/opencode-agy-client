/**
 * Antigravity (opencode-agy-client) for OpenCode Rune.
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

    const fire = () => { if (!disposed) changed.Fire(); };
    const trackTask = (handle) => { if (handle) tasks.push(handle); return handle; };
    const cancelRetry = (handle) => { if (handle && typeof handle.cancel === "function") handle.cancel(); return null; };
    const isTransientRpcUnavailable = (err) =>
        helpers.extractRpcError(err).kind === "none" && /rpc is unavailable/i.test(helpers.formatRpcError(err));
    const routedSession = () => {
        const s = Sessions.Routed();
        return s === undefined || s === null ? undefined : s;
    };
    const sessionDirectory = (s) => (s && typeof s.directory === "string" && s.directory !== "" ? s.directory : undefined);
    const providerModel = (sessionId) => {
        const s = Sessions.Get(sessionId);
        return s && s.providerId === PROVIDER_ID ? s : undefined;
    };
    const isCommandsEnabled = () => !state.snapshot || state.snapshot.effective.gui.commands !== false;
    const isQuotaPillEnabled = () => !state.snapshot || state.snapshot.effective.gui.quotaPill !== false;

    async function callAgyRpc(method, input, directory) {
        const response = await Server.RpcAsync(RPC_ID, method, input || {}, directory ? { directory: directory } : undefined);
        return disposed ? undefined : helpers.unwrapRpcPayload(method, response);
    }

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

    function updateUpdatePrefs(autoCheck, lastCheckedAt) {
        const prefs = updatePrefs.Get();
        updatePrefs.Set({
            autoCheck: autoCheck !== undefined ? autoCheck : !(prefs && prefs.autoCheck === false),
            lastCheckedAt: lastCheckedAt !== undefined ? lastCheckedAt : (prefs && typeof prefs.lastCheckedAt === "number" ? prefs.lastCheckedAt : 0),
        });
    }

    function commitSnapshot(result) {
        state.snapshot = result;
        if (result && result.effective && result.effective.updates) {
            const nextAuto = result.effective.updates.autoCheck !== false;
            const prefs = updatePrefs.Get();
            if (!prefs || prefs.autoCheck !== nextAuto) updateUpdatePrefs(nextAuto, undefined);
        }
        if (result.requiresRefresh !== undefined) state.needsRefresh = result.requiresRefresh === true;
        const portInfo = result.quotaBridgePort;
        if (portInfo && !portInfo.readOnly && portInfo.port !== lastLoadedPort && !portEditor.Focused()) {
            lastLoadedPort = portInfo.port;
            portEditor.SetText(portInfo.port > 0 ? String(portInfo.port) : "0");
        }
    }

    function applySnapshot(snapshot) {
        state.settingsError = "";
        commitSnapshot(snapshot);
    }

    async function loadSettings(attempt) {
        const retryAttempt = typeof attempt === "number" ? attempt : 0;
        settingsRetryHandle = cancelRetry(settingsRetryHandle);
        state.loading = true;
        fire();
        try {
            const snapshot = helpers.parseSettingsSnapshot(await callAgyRpc("getSettings", {}, undefined));
            if (disposed) return;
            if (snapshot) applySnapshot(snapshot);
            else state.settingsError = "Antigravity settings response was not recognized.";
        } catch (err) {
            if (disposed) return;
            if (isTransientRpcUnavailable(err) && retryAttempt < RPC_RETRY_MAX_ATTEMPTS) {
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
        if (!check.ok) { Toast.Error("Antigravity", check.message); return; }
        await mutateSettings(
            { quotaBridge: { port: check.port } },
            check.port === null ? "Local quota bridge port reset to Auto." : "Local quota bridge port saved.",
        );
    }

    async function saveQuotaBridgeToken() {
        const check = helpers.validateQuotaBridgeToken(tokenEditor.Text());
        if (!check.ok) { Toast.Error("Antigravity", check.message); return; }
        if (await mutateSettings({ quotaBridge: { token: check.token } }, "Quota bridge token saved.")) tokenEditor.SetText("");
    }

    async function clearQuotaBridgeToken() {
        if (await mutateSettings({ quotaBridge: { token: null } }, "Quota bridge token cleared.")) tokenEditor.SetText("");
    }

    async function resetAllSettings() {
        if (disposed || state.saving) return;
        const count = helpers.countSettingsOverrides(state.snapshot ? state.snapshot.overrides : undefined);
        const confirmed = await Dialog.ConfirmAsync({
            title: "Reset Antigravity settings",
            body: count > 0
                ? "Clear " + count + " saved setting" + (count === 1 ? "" : "s") + " and revert to built-in defaults?"
                : "Revert Antigravity settings to built-in defaults?",
            confirmLabel: "Reset all settings",
            destructive: true,
        });
        if (confirmed && !disposed) await saveSettings("resetSettings", {}, "Settings reset to defaults.");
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
            Dialog.Open(verbose ? "status.verbose" : "status", {
                title: title,
                markdown: result.markdown !== undefined ? result.markdown : result.summary,
            });
        } catch (err) {
            if (!disposed) Toast.Error(title, helpers.formatRpcError(err));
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
        if (!session || helpers.isBlockActive(state.block, System.Now())) return;
        state.quotaLoading = true;
        state.quotaSessionId = session.id;
        fire();
        try {
            const res = helpers.parseQuotaResponse(await callAgyRpc("quota", {}, sessionDirectory(session)));
            if (disposed) return;
            applyQuota(session.id, res.entries, res.text, System.Now());
        } catch (err) {
            if (disposed) return;
            if (!showErrors && isTransientRpcUnavailable(err) && retryAttempt < RPC_RETRY_MAX_ATTEMPTS && !helpers.isBlockActive(state.block, System.Now())) {
                quotaRetryHandle = task.delay(RPC_RETRY_DELAY_SECONDS, () => {
                    quotaRetryHandle = null;
                    if (!disposed && !helpers.isBlockActive(state.block, System.Now())) void refreshQuota(false, retryAttempt + 1);
                });
                state.quotaLoading = false;
                fire();
                return;
            }
            const block = helpers.extractRpcError(err);
            if (block.kind !== "none") applyBlock(block);
            else { state.alert = helpers.formatRpcError(err); fire(); }
            if (showErrors) Toast.Error("Antigravity Quota", helpers.formatRpcError(err));
        }
        state.quotaLoading = false;
        fire();
    }

    async function runRefresh() {
        const session = routedSession();
        if (!session) { Toast.Info("Antigravity", "Open a session first to refresh its Antigravity ACP session."); return; }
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
            if (!disposed) Toast.Error("Antigravity: Refresh ACP session", helpers.formatRpcError(err));
        }
    }

    const pluginLoc = (dir) => (dir ? "?location%5Bdirectory%5D=" + Server.EncodeUri(dir) : "");

    async function requestPlugin(path, body, fallback) {
        const res = await Server.RequestAsync(body === undefined ? "GET" : "POST", path, body);
        if (!res || !res.ok) {
            let msg = "";
            if (helpers.isRecord(res)) {
                if (helpers.isRecord(res.json) && typeof res.json.message === "string") msg = res.json.message;
                if (msg === "" && typeof res.text === "string") msg = helpers.normalizeSingleLine(res.text);
                if (msg === "" && typeof res.error === "string") msg = res.error;
            }
            const err = { type: "rpc.plugin", message: msg || fallback };
            if (helpers.isRecord(res) && typeof res.status === "number") err.status = res.status;
            throw err;
        }
        return helpers.extractPluginList(helpers.isRecord(res.json) ? res.json : undefined);
    }

    function updateFlowAdapter() {
        const q = pluginLoc(sessionDirectory(routedSession()));
        return {
            isAborted: () => disposed,
            getStatus: () => state.updateStatus,
            setStatus: (s) => { state.updateStatus = s; fire(); },
            setUpdateAvailable: (a) => { state.updateAvailable = a === true; fire(); },
            listPlugins: () => requestPlugin("/api/plugin" + q, undefined, "The server's plugin list could not be loaded."),
            checkPlugin: (target) => requestPlugin("/api/plugin/check" + q, { target }, "The server could not check for plugin updates."),
            updatePlugin: (target) => requestPlugin("/api/plugin/update" + q, { targets: [target] }, "The update did not install. Check the server's plugin list and try again."),
            recordLastCheckedAt: () => updateUpdatePrefs(undefined, System.Now()),
            showInfo: (m) => Toast.Info("Antigravity Updates", m),
            showAutoUpdateAvailable: (version, install) =>
                Toast.Show({
                    title: "Antigravity Update Available",
                    description: helpers.formatUpdateAvailableMessage(version),
                    variant: "default",
                    duration: 10,
                    actions: [{ label: "Install update", variant: "primary", run: () => { if (install) void installPluginUpdate(install.target); } }],
                }),
            confirmInstall: (version) =>
                Dialog.ConfirmAsync({
                    title: "Antigravity Update Available",
                    body: helpers.formatUpdateAvailableMessage(version) + " OpenCode will download the update and reload the plugin.",
                    confirmLabel: "Install update",
                    cancelLabel: "Later",
                }),
            showUpdating: () => {
                const t = Toast.Show({ title: "Updating opencode-agy-client", description: "Downloading and installing update...", variant: "loading", persistent: true });
                return () => t.Dismiss();
            },
            showUpdated: () => Toast.Success("Antigravity Updated", "opencode-agy-client updated. Reload or restart OpenCode Rune if needed for Rune plugin changes."),
            showError: (m) => Toast.Error("Antigravity Updates", m),
            describeUnavailableInstall: (install) =>
                install.kind === "local"
                    ? helpers.formatLocalInstallMessage(install.path)
                    : install.kind === "other"
                      ? "opencode-agy-client is installed from " + (install.sourceType || "another source") + "; manage updates for that source."
                      : "opencode-agy-client was not found in the server's plugin list.",
            reportAutoCheckErrors: true,
        };
    }

    async function installPluginUpdate(target) {
        if (disposed || !target || state.updateStatus === "updating") return;
        const a = updateFlowAdapter();
        a.setStatus("updating");
        const stop = a.showUpdating();
        try {
            await a.updatePlugin(target);
            if (!disposed) { a.setUpdateAvailable(false); a.showUpdated(); }
        } catch (err) {
            if (!disposed) a.showError(helpers.formatRpcError(err));
        } finally {
            stop();
            a.setStatus("idle");
        }
    }

    async function runCheckForUpdates(manual) {
        if (!disposed) await helpers.runAgyUpdateFlow(updateFlowAdapter(), { manual: manual });
    }

    async function toggleAutoUpdateCheck() {
        const prefs = updatePrefs.Get();
        const current = state.snapshot ? state.snapshot.effective.updates.autoCheck !== false : !(prefs && prefs.autoCheck === false);
        const next = !current;
        const msg = next ? "Automatic update checks are on." : "Automatic update checks are off.";
        if (state.snapshot) { await mutateSettings({ updates: { autoCheck: next } }, msg); return; }
        updateUpdatePrefs(next, undefined);
        Toast.Info("Antigravity", msg);
        fire();
    }

    function renderControlRows(section, effective) {
        return helpers.AGY_SETTINGS_CONTROL_ROWS.filter((spec) => spec.section === section).map((spec) => {
            const control = spec.kind === "select"
                ? ui.select({
                      key: spec.id + "-select",
                      label: spec.title,
                      options: spec.options,
                      value: spec.readSelect(effective),
                      disabled: state.saving,
                      onChange: (event) => { void mutateSettings(spec.patchSelect(event.value)); },
                  })
                : ui.switch({
                      key: spec.id + "-switch",
                      label: spec.title,
                      checked: spec.read(effective),
                      disabled: state.saving,
                      onChange: (event) => {
                          const next = event.checked === true;
                          void mutateSettings(spec.patch(next), spec.toastMessage ? spec.toastMessage(next) : undefined);
                      },
                  });
            return ui.settingsRow({ id: spec.id, title: spec.title, description: spec.description }, control);
        });
    }

    function renderSection(key, title, rows, footer) {
        if (footer === undefined) return ui.settingsList({ key: key, title: title }, rows);
        return ui.col({ key: key, w: "full", gap: 8 }, [
            ui.settingsList({ title: title }, rows),
            ui.text(footer, { size: 12, color: "text-weak", wrap: true, px: 2 }),
        ]);
    }

    function renderMcpSection(opts) {
        const snapshot = state.snapshot;
        const lists = opts.lists(snapshot.effective);
        const serverRows = helpers.buildMcpServerRows(snapshot.availableMcpServers, lists.allow, lists.deny, opts.scope);
        const rows = opts.leadingRows(serverRows);
        if (serverRows.length === 0) {
            if (opts.emptyRow) rows.push(opts.emptyRow());
        } else {
            const scopeLabel = opts.scope === "codeMode" ? "Code Mode" : "ACP MCP forwarding";
            rows.push(
                ...ui.each(
                    serverRows,
                    (row) => "agy-mcp-" + opts.scope + "-" + row.name,
                    (row) => [row.name, row.mode, row.description, row.available, row.eligible, state.saving].join("|"),
                    (row) => {
                        const rowKey = "agy-mcp-" + opts.scope + "-" + row.name;
                        const onMode = (mode) => {
                            const updated = helpers.applyMcpServerMode(lists.allow, lists.deny, row.name, mode);
                            void mutateSettings(opts.patch(updated));
                        };
                        return ui.settingsRow(
                            { key: rowKey, title: row.name, description: row.description },
                            !row.available
                                ? ui.button({ key: rowKey + "-remove", text: "Remove", icon: "trash", variant: "ghost", size: "small", disabled: state.saving, onPress: () => onMode("default") })
                                : ui.select({
                                      key: rowKey + "-mode",
                                      label: row.name + " (" + scopeLabel + ")",
                                      options: helpers.MCP_ACCESS_SELECT_OPTIONS,
                                      value: row.mode,
                                      disabled: state.saving || (!row.eligible && row.mode === "default"),
                                      onChange: (event) => onMode(event.value),
                                  }),
                        );
                    },
                ),
            );
        }
        return renderSection(opts.key, opts.title, rows, opts.footer);
    }

    function renderBridgeFieldControl(opts) {
        if (opts.readOnly) {
            return ui.field({
                key: opts.keyPrefix + "-field",
                editor: opts.editor,
                label: opts.label,
                ...(opts.secure ? { secure: true } : {}),
                readOnly: true,
                disabled: true,
                placeholder: opts.readOnlyPlaceholder,
            });
        }
        const check = opts.validate(opts.editor.Text());
        const invalid = opts.editor.Text().trim() !== "" && !check.ok;
        const controls = [
            ui.field({
                key: opts.keyPrefix + "-field",
                editor: opts.editor,
                label: opts.label,
                ...(opts.secure ? { secure: true } : {}),
                invalid: invalid,
                disabled: state.saving,
                placeholder: opts.placeholder,
                onSubmit: opts.onSave,
            }),
            ui.button({
                key: opts.keyPrefix + "-save",
                text: "Save",
                variant: "contrast",
                size: "small",
                disabled: state.saving || !check.ok,
                onPress: opts.onSave,
            }),
        ];
        if (opts.onClear) {
            controls.push(ui.button({ key: opts.keyPrefix + "-clear", text: "Clear", variant: "neutral", size: "small", disabled: state.saving, onPress: opts.onClear }));
        }
        const row = ui.row({ key: opts.keyPrefix + "-controls-row", gap: 8, align: "center" }, controls);
        return invalid
            ? ui.col({ key: opts.keyPrefix + "-controls", w: "full", gap: 4 }, [row, ui.text(check.message, { size: 12, color: "status-danger", wrap: true })])
            : row;
    }

    function renderSettingsPage(view) {
        return view.Memo("agy-settings-page", [changed.Version(), String(portEditor.Version()), String(tokenEditor.Version())].join("|"), () => {
            if (state.loading && !state.snapshot) {
                return ui.row({ key: "agy-settings-loading", w: "full", gap: 10, align: "center", py: 24 }, [
                    ui.loader({ size: 16 }),
                    ui.text("Loading Antigravity settings\u2026", { size: 13, color: "text-weak" }),
                ]);
            }
            if (!state.snapshot) {
                return ui.col({ key: "agy-settings-error", w: "full", gap: 12, py: 24 }, [
                    ui.text(state.settingsError || "Antigravity settings are unavailable.", { size: 13, color: "status-danger", wrap: true }),
                    ui.button({ key: "agy-settings-retry", text: "Retry", icon: "refresh", variant: "neutral", size: "small", onPress: () => { void loadSettings(); } }),
                ]);
            }

            const snap = state.snapshot;
            const { effective, overrides, quotaBridgePort: portInfo, quotaBridgeToken: tokenInfo } = snap;
            const sections = [];

            const noticeRows = [];
            if (snap.legacyOptionsNotice) noticeRows.push(ui.settingsRow({ key: "agy-notice-legacy", title: "Old opencode.json(c) options", description: snap.legacyOptionsNotice }));
            if (state.settingsError) noticeRows.push(ui.settingsRow({ key: "agy-notice-error", title: "Settings error", description: state.settingsError }));
            if (state.needsRefresh) {
                const session = routedSession();
                noticeRows.push(
                    ui.settingsRow(
                        { key: "agy-notice-refresh", title: "Active ACP sessions need refresh", description: "Bridge, MCP, or authentication settings changed. New ACP sessions pick them up automatically; run /agy-refresh for active sessions." },
                        session ? ui.button({ key: "agy-notice-refresh-button", text: "Refresh active session", icon: "refresh", variant: "contrast", size: "small", onPress: () => { void runRefresh(); } }) : undefined,
                    ),
                );
            }
            if (noticeRows.length > 0) sections.push(renderSection("agy-notice", "Notice", noticeRows));

            const canClearToken = (overrides.quotaBridge && overrides.quotaBridge.hasTokenOverride === true) || tokenInfo.source === "storage";
            const overrideCount = helpers.countSettingsOverrides(overrides);

            sections.push(
                renderSection("agy-section-desktop-tui", "Desktop & TUI", renderControlRows("desktop-tui", effective), "UI changes apply immediately without restarting active sessions."),
                renderSection("agy-section-updates", "Updates", [
                    ...renderControlRows("updates", effective),
                    ui.settingsRow(
                        {
                            id: "agy-updates-check-now",
                            title: "Check for updates",
                            description: state.updateAvailable ? "An opencode-agy-client update is available to install." : "Check npm for a newer opencode-agy-client release and install if available.",
                        },
                        ui.button({
                            key: "agy-updates-check-now-button",
                            text: state.updateAvailable ? "Install update" : "Check for updates",
                            icon: "download",
                            variant: state.updateAvailable ? "contrast" : "neutral",
                            size: "small",
                            loading: state.updateStatus !== "idle",
                            disabled: state.saving && state.updateStatus === "idle",
                            onPress: () => { void runCheckForUpdates(true); },
                        }),
                    ),
                ]),
                renderSection("agy-section-bridges", "Bridges & Authentication", renderControlRows("bridges", effective), "Bridge and authentication changes apply to new ACP sessions. Run /agy-refresh for active sessions."),
                renderMcpSection({
                    key: "agy-section-code-mode",
                    title: "Code Mode MCP Access",
                    footer: CODE_MODE_FOOTER,
                    scope: "codeMode",
                    lists: (e) => ({ allow: e.codeMode.mcpAllow, deny: e.codeMode.mcpDeny }),
                    patch: (u) => ({ codeMode: { mcpAllow: u.allow, mcpDeny: u.deny } }),
                    leadingRows: (serverRows) => [
                        ui.settingsRow({
                            id: "agy-codemode-mcp",
                            title: serverRows.length === 0 ? "No OpenCode MCP servers detected" : "Code Mode MCP allowlist & denylist",
                            description: serverRows.length === 0 ? "Add MCP servers in opencode.jsonc to allowlist or denylist them for Code Mode." : "Select Allow, Deny, or Default for each OpenCode MCP server.",
                        }),
                    ],
                }),
                renderMcpSection({
                    key: "agy-section-forward",
                    title: "ACP MCP Forwarding",
                    footer: FORWARD_FOOTER,
                    scope: "mcpForward",
                    lists: (e) => ({ allow: e.mcpForward.allow, deny: e.mcpForward.deny }),
                    patch: (u) => ({ mcpForward: { allow: u.allow, deny: u.deny } }),
                    leadingRows: () => renderControlRows("mcp-forward", effective),
                    emptyRow: () => ui.settingsRow({ key: "agy-mcp-forward-empty", title: "No OpenCode MCP servers detected", description: "Add MCP servers in opencode.jsonc to configure forwarding allow/deny lists." }),
                }),
                renderSection("agy-section-quota-bridge", "Quota Bridge", [
                    ...renderControlRows("quota-bridge", effective),
                    ui.settingsRow(
                        { id: "agy-quota-bridge-port", title: "Quota bridge port", description: helpers.describeQuotaBridgePort(portInfo) },
                        renderBridgeFieldControl({
                            keyPrefix: "agy-quota-bridge-port",
                            editor: portEditor,
                            label: "Quota bridge port",
                            readOnly: portInfo.readOnly,
                            readOnlyPlaceholder: portInfo.port > 0 ? String(portInfo.port) : "Set via OPENCODE_AGY_QUOTA_BRIDGE_PORT",
                            placeholder: portInfo.port > 0 ? String(portInfo.port) + " (saved)" : "0 = Auto (OS-assigned)",
                            validate: helpers.validateQuotaBridgePortInput,
                            onSave: () => { void saveQuotaBridgePort(); },
                        }),
                    ),
                    ui.settingsRow(
                        { id: "agy-quota-bridge-token", title: "Quota bridge access token", description: helpers.describeQuotaBridgeToken(tokenInfo) },
                        renderBridgeFieldControl({
                            keyPrefix: "agy-quota-bridge-token",
                            editor: tokenEditor,
                            label: "Quota bridge access token",
                            secure: true,
                            readOnly: tokenInfo.readOnly,
                            readOnlyPlaceholder: tokenInfo.masked ? tokenInfo.masked : "Set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN",
                            placeholder: "Enter new token (32+ chars)",
                            validate: helpers.validateQuotaBridgeToken,
                            onSave: () => { void saveQuotaBridgeToken(); },
                            onClear: canClearToken ? () => { void clearQuotaBridgeToken(); } : undefined,
                        }),
                    ),
                ], "Quota bridge changes apply immediately without restarting active sessions."),
                renderSection("agy-section-reset", "Reset", [
                    ui.settingsRow(
                        {
                            id: "agy-settings-reset",
                            title: "Reset Antigravity settings",
                            description: overrideCount > 0 ? "Clear " + overrideCount + " saved setting" + (overrideCount === 1 ? "" : "s") + " and revert to built-in defaults." : "No saved settings; currently using built-in defaults.",
                        },
                        ui.button({ key: "agy-settings-reset-button", text: "Reset all settings", icon: "reset", variant: "danger", size: "small", disabled: state.saving || overrideCount === 0, onPress: () => { void resetAllSettings(); } }),
                    ),
                ]),
            );

            return ui.col({ key: "agy-settings-sections", w: "full", gap: 22, pb: 24 }, sections);
        });
    }

    ctx.AddSettingsPage({
        id: "antigravity",
        title: "Antigravity",
        description: "Antigravity bridges, MCP access, and local quota bridge",
        icon: "antigravity",
        render: renderSettingsPage,
        renderActions: (view) =>
            view.Memo("agy-settings-actions", [changed.Version(), String(portEditor.Version()), String(tokenEditor.Version())].join("|"), () =>
                ui.row({ key: "agy-settings-actions-row", gap: 8, align: "center" }, [
                    ui.button({ key: "agy-settings-refresh", text: "Refresh", icon: "refresh", variant: "neutral", size: "small", disabled: state.saving, onPress: () => { void loadSettings(); } }),
                ]),
            ),
    });

    const pillDetailColor = (t) => (t === "danger" ? "status-danger" : t === "warning" ? "status-warning" : t === "success" ? "status-success" : "text-weak");

    function buildPillViewForSession(sessionId) {
        const s = providerModel(sessionId);
        if (!s) return undefined;
        return helpers.buildComposerPillView({
            providerID: s.providerId,
            modelID: s.modelId,
            entries: state.quotaSessionId === s.id ? state.quotaEntries : [],
            loading: state.quotaLoading && state.quotaSessionId === s.id,
            hasError: state.alert !== "",
            idleIcon: "antigravity",
            block: state.block,
            alert: state.alert,
            updateAvailable: state.updateAvailable,
            nowMs: System.Now(),
            actions: {
                showStatus: () => { void runStatus(false); },
                showVerboseStatus: () => { void runStatus(true); },
                showQuota: () => { void runQuota(); },
                refreshSession: () => { void runRefresh(); },
                checkForUpdates: () => { void runCheckForUpdates(true); },
            },
        });
    }

    ctx.AddComposerPill({
        id: "quota",
        show: (props) => {
            if (!isQuotaPillEnabled()) return null;
            return buildPillViewForSession(props.sessionId) ?? null;
        },
        renderMenu: (view, props) => {
            const entries = state.quotaSessionId === props.sessionId ? state.quotaEntries : [];
            const version = [
                changed.Version(), props.sessionId, state.quotaSessionId, state.quotaLoading ? "loading" : "idle",
                state.alert, state.block.kind + ":" + String(state.block.untilMs), state.updateStatus,
                state.updateAvailable ? "update" : "current", String(state.quotaUpdatedAt),
                entries.map((e) => String(e.percentRemaining)).join(","),
            ].join("|");
            return view.Memo("agy-quota-pill-menu-" + props.sessionId, version, () => {
                const pillView = buildPillViewForSession(props.sessionId);
                if (!pillView) return null;
                const infoRows = pillView.rows.filter((r) => r.kind !== "action");
                const actionRows = pillView.rows.filter((r) => r.kind === "action");
                const lead = (row, size) => [
                    ...(typeof row.icon === "string" && row.icon !== "" ? [ui.icon(row.icon, { size: 13, ...(row.tone !== undefined ? { tone: row.tone } : {}) })] : []),
                    ui.text(row.label, { size, truncate: true, grow: 1 }),
                ];
                const children = [
                    ...infoRows.map((row) =>
                        ui.row({ key: "agy-pill-row-" + row.id, w: "full", align: "center", justify: "between", gap: 8, px: 8, py: 4 }, [
                            ...(typeof row.percent === "number"
                                ? [ui.progressCircle({ percentage: row.percent, size: 14, track: "border-weak", progress: pillDetailColor(row.tone) }), ui.text(row.label, { size: 11, truncate: true, grow: 1 })]
                                : lead(row, 11)),
                            ...(row.detail !== undefined
                                ? [row.id === "alert" && typeof row.detail === "string" && row.detail !== "" ? ui.badge({ text: row.detail }) : ui.text(row.detail, { size: 11, tabular: true, color: pillDetailColor(row.tone) })]
                                : []),
                        ]),
                    ),
                    ...(infoRows.length > 0 && actionRows.length > 0 ? [ui.divider({ key: "agy-pill-divider", mx: 6, my: 4 })] : []),
                    ...actionRows.map((row) =>
                        ui.row(
                            { key: "agy-pill-action-" + row.id, w: "full", align: "center", justify: "between", gap: 8, px: 8, py: 5, radius: 6, cursor: "pointer", hover: "surface-hover", onPress: () => { Popover.Close(); row.run(); } },
                            [...lead(row, 12), ...(row.detail !== undefined ? [ui.text(row.detail, { size: 11, color: pillDetailColor(row.tone) })] : [])],
                        ),
                    ),
                ];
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
    for (const d of helpers.AGY_COMMAND_DESCRIPTORS) {
        ctx.AddCommand({ id: d.id, title: d.title, description: d.description, keywords: d.keywords, group: d.group, enabled: isCommandsEnabled, run: COMMAND_RUNNERS[d.id] });
    }

    function renderTextDialog(opts) {
        const bodyProps = { key: opts.keyPrefix + "-dialog-body", w: "full", grow: 1, minH: 0, scrollY: true, px: 16, py: 4, ...(opts.bodyGap !== undefined ? { gap: opts.bodyGap } : {}) };
        return ui.col({ key: opts.keyPrefix + "-dialog", w: "full", h: "full", gap: 12 }, [
            ui.dialogHeader({ title: opts.heading, description: opts.description }),
            ui.col(bodyProps, [opts.body]),
            ui.row({ key: opts.keyPrefix + "-dialog-actions", w: "full", gap: 8, justify: "end", px: 16, pt: 4, pb: 16 }, [
                ui.button({
                    key: opts.keyPrefix + "-dialog-copy",
                    text: "Copy",
                    icon: "copy",
                    variant: "neutral",
                    size: "small",
                    onPress: () => {
                        try { System.CopyText(opts.copyText); Toast.Info(opts.copyTitle); } catch (err) { Toast.Error(opts.copyTitle, helpers.formatRpcError(err)); }
                    },
                }),
                ui.button({ key: opts.keyPrefix + "-dialog-close", text: "Close", variant: "contrast", size: "small", onPress: () => Dialog.Close() }),
            ]),
        ]);
    }

    const renderStatusDialog = (_view, props) => {
        const data = helpers.isRecord(props.data) ? props.data : {};
        const markdown = typeof data.markdown === "string" ? data.markdown : "";
        return renderTextDialog({
            keyPrefix: "agy-status",
            heading: typeof data.title === "string" && data.title !== "" ? data.title : "Antigravity Status",
            description: "Antigravity ACP bridge and session status",
            body: ui.markdown({ source: markdown, size: 13, lineHeight: 20, selectable: true }),
            bodyGap: 8,
            copyText: markdown,
            copyTitle: "Copied Antigravity status",
        });
    };
    ctx.AddDialog({ id: "status", title: "Antigravity Status", size: "large", render: renderStatusDialog });
    ctx.AddDialog({ id: "status.verbose", title: "Antigravity Status (Verbose)", size: "x-large", render: renderStatusDialog });
    ctx.AddDialog({
        id: "quota",
        title: "Antigravity Quota",
        size: "large",
        render: (_view, props) => {
            const text = helpers.isRecord(props.data) && typeof props.data.text === "string" ? props.data.text : "";
            return renderTextDialog({
                keyPrefix: "agy-quota",
                heading: "Antigravity Quota",
                description: "Remaining Antigravity model quota",
                body: ui.code({ content: text, language: "text", wrap: true }),
                copyText: text,
                copyTitle: "Copied Antigravity quota",
            });
        },
    });

    const stopRpcEvents = helpers.subscribeAgyRpcEvents(
        {
            on: (type, handler) => {
                const conn = Server.OnEvent(type).Connect((e) => handler(e));
                return () => { if (conn && typeof conn.Disconnect === "function") conn.Disconnect(); };
            },
        },
        {
            onSettingsChanged: (event) => { if (!disposed) { applySnapshot(event); fire(); } },
            onQuotaUpdated: (payload) => { if (!disposed) applyQuota(state.quotaSessionId, payload.entries, payload.text, payload.updatedAt); },
            onStateChanged: (nextBlock) => {
                if (disposed) return;
                const next = applyBlock(nextBlock);
                const notice = next ? next.notice : undefined;
                if (!notice) return;
                if (notice.transition === "blocked") {
                    if (nextBlock.kind === "tos_disabled") Toast.Error(notice.title, notice.message);
                    else Toast.Info(notice.title, notice.message);
                } else {
                    Toast.Success(notice.title, notice.message);
                    void refreshQuota(true);
                }
            },
            onSessionReset: (payload) => {
                if (disposed) return;
                const resetId = typeof payload.sessionID === "string" ? payload.sessionID : "";
                const session = routedSession();
                const targetsRouted = resetId === "" || resetId === (session ? session.id : "");
                const targetsCached = resetId !== "" && resetId === state.quotaSessionId;
                if (!targetsRouted && !targetsCached) return;
                const cleared = helpers.nextBlockAlertState({ block: state.block, alert: state.alert }, { kind: "session_reset" }, System.Now());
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
        },
    );

    Server.Connected.Connect((connected) => {
        const was = state.connected;
        state.connected = connected === true;
        fire();
        if (!was && state.connected && !disposed) {
            void loadSettings();
            if (!helpers.isBlockActive(state.block, System.Now())) void refreshQuota(false);
        }
    });

    Sessions.RoutedChanged.Connect(() => { if (!disposed) { fire(); void refreshQuota(false); } });

    void loadSettings();
    void refreshQuota(false);

    trackTask(task.spawn(async () => {
        while (!disposed) {
            await task.wait(QUOTA_REFRESH_SECONDS);
            if (disposed) return;
            if (state.connected === true && !helpers.isBlockActive(state.block, System.Now())) await refreshQuota(false);
        }
    }));

    const cancelAutoUpdateCheck = helpers.scheduleAutoUpdateCheck(
        {
            shouldCheck: () => {
                const prefs = updatePrefs.Get();
                const effectivePrefs = state.snapshot ? { autoCheck: state.snapshot.effective.updates.autoCheck !== false, lastCheckedAt: prefs ? prefs.lastCheckedAt : 0 } : prefs;
                return helpers.shouldRunAutoUpdateCheck(effectivePrefs, System.Now(), helpers.UPDATE_CHECK_INTERVAL_MS);
            },
            run: () => { void runCheckForUpdates(false); },
            isDisposed: () => disposed,
        },
        {
            delayMs: helpers.AUTO_UPDATE_DELAY_MS,
            schedule: (run, delayMs) => {
                const handle = task.delay(delayMs / 1000, run);
                return () => { if (handle && typeof handle.cancel === "function") handle.cancel(); };
            },
        },
    );

    ctx.Disposing.Connect(() => {
        disposed = true;
        settingsRetryHandle = cancelRetry(settingsRetryHandle);
        quotaRetryHandle = cancelRetry(quotaRetryHandle);
        cancelAutoUpdateCheck();
        stopRpcEvents();
        for (const t of tasks) t.cancel();
        tasks.length = 0;
    });
});

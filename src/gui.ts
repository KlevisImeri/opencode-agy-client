/// <reference path="./solid-js.d.ts" />
import { Command, ComposerPill, Plugin, SettingsPage, Store, createKeyed, createLatest, type MountedSession, type UiSelectOption } from "@opencode/plugin/gui";
import { Schema } from "effect";
import { createComponent as h } from "solid-js";
import { AgyRpc, type AgyBlockState, type AgySettingsSnapshot, type AgyUpdateSettingsInput } from "./rpc.js";
import {
  AGY_COMMAND_DESCRIPTORS, AGY_SETTINGS_CONTROL_ROWS, AGY_SETTINGS_PAGE_ID, AGY_SETTINGS_SEARCH_ENTRIES, AUTO_UPDATE_COMMAND_TITLES,
  GUI_PROVIDER_ID, MCP_ACCESS_SELECT_OPTIONS, applyMcpServerMode, buildComposerPillView, buildGuiRpcOptions, buildMcpServerRows,
  combineAbortSignals, formatQuotaBridgePortDescription, formatQuotaBridgeTokenDescription, isSameGuiQuotaRequest, isSameGuiServerConnection,
  parseQuotaResponse, parseStatusResponse, resolveGuiQuotaRequest, resolveGuiRpcTarget, resolveGuiServerConnection,
  resolveGuiSessionDirectory, resolveGuiSettingsServerConnection, selectServerQuotaEntries,
  type AgySettingsControlSpec, type GuiQuotaRequest, type GuiQuotaSnapshot, type GuiServerConnection, type McpServerAccessMode,
} from "./gui-helpers.js";
import {
  QUOTA_COLOR_LEGEND, QUOTA_REFRESH_INTERVAL_MS, SESSION_RESET_TOAST_MESSAGE, countSettingsOverrides, createQuotaSequenceGuard,
  extractBlockStateFromRpcError, formatQuotaDialogMessage, formatRpcError, formatSettingsError, formatUpdateAvailableMessage,
  isBlockActive, nextBlockAlertState, parseSettingsChangedEvent, parseSettingsSnapshot, runAgyUpdateFlow, scheduleAutoUpdateCheck,
  shouldRunAutoUpdateCheck, subscribeAgyRpcEvents, subscribeServerReconnect, validateQuotaBridgePortInput, validateQuotaBridgeTokenInput,
  type BlockAlertTransition, type PluginUpdatePrefs, type PluginUpdateStatus,
} from "./tui-helpers.js";

const RECONNECT_DEBOUNCE_MS = 2_000;
const AGY_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="8" cy="8" rx="6.3" ry="3.15" transform="rotate(-30 8 8)"/><circle cx="8" cy="8" r="2.25"/></svg>';
const UpdatePrefsSchema = Schema.Struct({ autoCheck: Schema.Boolean, lastCheckedAt: Schema.Number });

type SettingsCommit =
  | { readonly patch: AgyUpdateSettingsInput; readonly clearTokenDraft?: boolean; readonly clearPortDraft?: boolean; readonly successMessage?: string }
  | { readonly reset: true };

interface GuiQuotaMemoryState {
  refreshTick: number;
  manualQuotas: Record<string, GuiQuotaSnapshot | undefined>;
  pushedQuotas: Record<string, GuiQuotaSnapshot | undefined>;
  blocks: Record<string, AgyBlockState | undefined>;
  alerts: Record<string, string | undefined>;
  updateAvailable: boolean;
  updateStatus: PluginUpdateStatus;
  effectiveGui: { quotaPill: boolean; commands: boolean };
  settingsSnapshot?: AgySettingsSnapshot;
  settingsLoading: boolean;
  settingsSaving: boolean;
  settingsError?: string;
  settingsNeedsRefresh: boolean;
  tokenDraft: string;
  portDraft: string;
}

export default Plugin.define({
  icons: { antigravity: AGY_ICON_SVG, },
  stores: { updatePrefs: Store.global(UpdatePrefsSchema, { autoCheck: true, lastCheckedAt: 0 }) },
  setup(ctx) {
    const agyIcon = ctx.icons.antigravity;
    const [guiState, updateGuiState] = ctx.storage.memory<GuiQuotaMemoryState>("agy-quota-state-v2", {
      initial: {
        refreshTick: 0, manualQuotas: {}, pushedQuotas: {}, blocks: {}, alerts: {}, updateAvailable: false, updateStatus: "idle",
        effectiveGui: { quotaPill: true, commands: true }, settingsSnapshot: undefined, settingsLoading: false, settingsSaving: false,
        settingsError: undefined, settingsNeedsRefresh: false, tokenDraft: "", portDraft: "",
      },
    });

    let autoCheckOverride: boolean | undefined;
    let updateStatus: PluginUpdateStatus = "idle";
    let cancelAutoUpdateCheck: (() => void) | undefined;
    const lastQuotaFetchByServer = new Map<string, number>();
    const lastClientByServer = new Map<string, unknown>();
    const quotaSeq = createQuotaSequenceGuard();
    let disposed = false;
    let stopActiveSubscription: (() => void) | undefined;
    let stopActiveSettingsSubscription: (() => void) | undefined;
    let activeSettingsConnection: GuiServerConnection | undefined;

    const currentPortDraft = () => (typeof guiState.portDraft === "string" ? guiState.portDraft : "");
    const isCommandsEnabled = () => guiState.effectiveGui?.commands ?? true;
    const isQuotaPillEnabled = () => guiState.effectiveGui?.quotaPill ?? true;
    const getUpdatePrefs = (): PluginUpdatePrefs => ({
      autoCheck: autoCheckOverride ?? ctx.stores.updatePrefs.value.autoCheck,
      lastCheckedAt: ctx.stores.updatePrefs.value.lastCheckedAt,
    });
    const showToast = (title: string, description: string, variant: "default" | "success" | "error" | "loading" = "default", extra: Record<string, any> = {}) =>
      ctx.toast.show({ title, description, variant, ...extra });

    function setUpdatePrefs(patch: Partial<PluginUpdatePrefs>): void {
      if (typeof patch.autoCheck === "boolean") autoCheckOverride = patch.autoCheck;
      if (patch.autoCheck === false && cancelAutoUpdateCheck !== undefined) { cancelAutoUpdateCheck(); cancelAutoUpdateCheck = undefined; }
      ctx.stores.updatePrefs.update((draft) => {
        if (typeof patch.autoCheck === "boolean") draft.autoCheck = patch.autoCheck;
        if (typeof patch.lastCheckedAt === "number") draft.lastCheckedAt = patch.lastCheckedAt;
        return undefined;
      });
    }

    function serverIdForSessionID(sessionID: string | undefined): string | undefined {
      const id = sessionID ? ctx.sessions.list().find((e) => e.id === sessionID)?.server?.id : undefined;
      return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
    }

    function setServerAlert(serverId: string, block: AgyBlockState | undefined, alert: string | undefined): void {
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (!block || block.kind === "none") delete draft.blocks[serverId];
        else draft.blocks[serverId] = block;
        if (!alert) delete draft.alerts[serverId];
        else draft.alerts[serverId] = alert;
      });
    }

    function applyBlockTransition(serverId: string, event: { readonly kind: "state_changed"; readonly block: AgyBlockState } | { readonly kind: "quota_updated" } | { readonly kind: "session_reset" }): BlockAlertTransition {
      const transition = nextBlockAlertState({ block: guiState.blocks?.[serverId], alert: guiState.alerts?.[serverId] }, event);
      setServerAlert(serverId, transition.block, transition.alert);
      return transition;
    }

    function clearServerQuotaState(serverId: string): void {
      lastQuotaFetchByServer.delete(serverId);
      applyBlockTransition(serverId, { kind: "session_reset" });
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        delete draft.manualQuotas[serverId];
        delete draft.pushedQuotas[serverId];
      });
    }

    const bumpRefreshTick = () => updateGuiState((draft) => { draft.refreshTick += 1; });

    function applyServerQuota(serverId: string, entries: readonly GuiQuotaSnapshot["entries"][number][], updatedAt: number, source: "manual" | "pushed"): void {
      lastQuotaFetchByServer.set(serverId, updatedAt);
      applyBlockTransition(serverId, { kind: "quota_updated" });
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        const snapshot: GuiQuotaSnapshot = { serverId, entries: entries.map((e) => ({ ...e })), updatedAt };
        if (source === "manual") draft.manualQuotas[serverId] = snapshot;
        else draft.pushedQuotas[serverId] = snapshot;
      });
    }

    function applyServerError(serverId: string, err: unknown): void {
      const block = extractBlockStateFromRpcError(err);
      setServerAlert(serverId, block.kind === "cooldown" || block.kind === "tos_disabled" ? block : undefined, block.message);
    }

    function applySettingsSnapshot(snapshot: AgySettingsSnapshot, opts?: { readonly requiresRefresh?: boolean; readonly clearTokenDraft?: boolean; readonly clearPortDraft?: boolean }): void {
      setUpdatePrefs({ autoCheck: snapshot.effective.updates.autoCheck });
      updateGuiState((draft) => {
        draft.settingsSnapshot = snapshot;
        draft.settingsError = undefined;
        draft.effectiveGui = { quotaPill: snapshot.effective.gui.quotaPill, commands: snapshot.effective.gui.commands };
        if (opts?.requiresRefresh) draft.settingsNeedsRefresh = true;
        if (opts?.clearTokenDraft) draft.tokenDraft = "";
        if (opts?.clearPortDraft) draft.portDraft = "";
      });
    }

    const callStop = (stop: (() => void) | undefined) => { if (stop) try { stop(); } catch {} };

    function keyedConnection(source: () => GuiServerConnection | undefined, start: (conn: GuiServerConnection, sub: AbortController) => () => void): () => void {
      let stopActive: (() => void) | undefined;
      const stop = () => { const active = stopActive; stopActive = undefined; callStop(active); };
      createKeyed(
        source,
        (conn: GuiServerConnection) => {
          const sub = new AbortController();
          const onAbort = () => sub.abort();
          ctx.signal.addEventListener("abort", onAbort, { once: true });
          const stopHandlers = start(conn, sub);
          stopActive = () => { ctx.signal.removeEventListener("abort", onAbort); sub.abort(); stopHandlers(); };
        },
        { equals: isSameGuiServerConnection, otherwise: stop },
      );
      return stop;
    }

    const resolveTarget = (session?: MountedSession, signal?: AbortSignal) =>
      resolveGuiRpcTarget(session ?? ctx.sessions.current(), ctx.client, signal);

    function resolveSettingsTarget(conn?: GuiServerConnection, signal?: AbortSignal) {
      const session = ctx.sessions.current();
      const resolvedConn = conn ?? activeSettingsConnection ?? resolveGuiSettingsServerConnection(session, ctx.servers, ctx.client);
      if (!resolvedConn) return resolveTarget(session, signal);
      const directory = resolveGuiSessionDirectory(session);
      const options = buildGuiRpcOptions(directory, signal);
      return { client: resolvedConn.client, serverId: resolvedConn.serverId, ...(directory ? { directory } : {}), ...(options ? { options } : {}) };
    }

    async function fetchSettings(conn?: GuiServerConnection, options?: { readonly silent?: boolean; readonly signal?: AbortSignal }): Promise<AgySettingsSnapshot | undefined> {
      const sig = combineAbortSignals(ctx.signal, options?.signal);
      if (disposed || sig?.aborted) return undefined;
      if (!options?.silent) updateGuiState((d) => { d.settingsLoading = true; d.settingsError = undefined; });
      const target = resolveSettingsTarget(conn, sig);
      try {
        const parsed = parseSettingsSnapshot(await target.client.rpc(AgyRpc).getSettings({}, target.options));
        if (disposed || sig?.aborted || ctx.signal.aborted) return undefined;
        if (!parsed) {
          if (!options?.silent) updateGuiState((d) => { d.settingsError = "Received an invalid settings response from the Antigravity server."; });
          return undefined;
        }
        applySettingsSnapshot(parsed);
        return parsed;
      } catch (err) {
        if (!disposed && !sig?.aborted && !ctx.signal.aborted && !options?.silent) updateGuiState((d) => { d.settingsError = formatSettingsError(err); });
        return undefined;
      } finally {
        if (!disposed && !options?.silent && !ctx.signal.aborted) updateGuiState((d) => { d.settingsLoading = false; });
      }
    }

    async function commitSettings(request: SettingsCommit): Promise<boolean> {
      if (disposed || ctx.signal.aborted || guiState.settingsSaving) return false;
      const isReset = "reset" in request;
      if (isReset) {
        const ok = await ctx.dialogs.confirm({ title: "Reset Antigravity settings?", description: "This clears all saved settings and reverts to built-in defaults.", confirm: "Reset all settings", cancel: "Cancel", danger: true });
        if (disposed || ctx.signal.aborted || !ok) return false;
      }
      const target = resolveSettingsTarget(undefined, ctx.signal);
      const rpc = target.client.rpc(AgyRpc);
      updateGuiState((d) => { d.settingsSaving = true; d.settingsError = undefined; });
      try {
        const raw = isReset ? await rpc.resetSettings({}, target.options) : await rpc.updateSettings(request.patch, target.options);
        if (disposed || ctx.signal.aborted) return false;
        const parsed = parseSettingsChangedEvent(raw);
        if (!parsed) throw new Error("Received an invalid settings response from the Antigravity server.");
        applySettingsSnapshot(parsed, { requiresRefresh: parsed.requiresRefresh, clearTokenDraft: isReset || request.clearTokenDraft, clearPortDraft: isReset || request.clearPortDraft });
        if (isReset) {
          showToast("Antigravity Settings Reset", parsed.requiresRefresh ? "Saved settings cleared. Run /agy-refresh in active sessions to apply bridge and MCP changes." : "All saved settings were reset.", "success");
        } else if (parsed.requiresRefresh) {
          showToast("Antigravity Settings", "Saved. Changes apply to new ACP sessions — run /agy-refresh in active sessions.", "default");
        } else if (request.successMessage) {
          showToast("Antigravity Settings", request.successMessage, "success");
        }
        return true;
      } catch (err) {
        if (disposed || ctx.signal.aborted) return false;
        const msg = formatSettingsError(err);
        updateGuiState((d) => { d.settingsError = msg; });
        showToast("Antigravity Settings", msg, "error");
        return false;
      } finally {
        if (!disposed && !ctx.signal.aborted) updateGuiState((d) => { d.settingsSaving = false; });
      }
    }

    async function saveQuotaBridgeField(kind: "port" | "token"): Promise<void> {
      if (kind === "token") {
        const v = validateQuotaBridgeTokenInput(guiState.tokenDraft);
        if (v.ok === false) { updateGuiState((d) => { d.settingsError = v.message; }); return; }
        await commitSettings({ patch: { quotaBridge: { token: v.token } }, clearTokenDraft: true, successMessage: "Quota bridge token saved." });
      } else {
        const v = validateQuotaBridgePortInput(currentPortDraft());
        if (v.ok === false) { updateGuiState((d) => { d.settingsError = v.message; }); return; }
        await commitSettings({ patch: { quotaBridge: { port: v.port } }, clearPortDraft: true, successMessage: v.port === null ? "Quota bridge port set to Auto." : "Quota bridge port saved." });
      }
    }

    async function copyToClipboard(text: string, title: string): Promise<void> {
      try {
        await ctx.system.copy(text);
        if (!disposed && !ctx.signal.aborted) showToast(title, "Copied to clipboard.", "success");
      } catch (err) {
        if (!disposed && !ctx.signal.aborted) showToast(title, formatRpcError(err), "error");
      }
    }

    function openModal(options: { readonly title: string; readonly size: "large" | "x-large"; readonly copyText: string; readonly renderBody: () => unknown }): void {
      const ui = ctx.ui;
      ctx.dialogs.open((dialog) =>
        h(ui.Dialog, {
          title: options.title,
          size: options.size,
          get children() { return options.renderBody(); },
          get footer() {
            return [
              h(ui.Button, { variant: "neutral", icon: "copy", onClick: () => { void copyToClipboard(options.copyText, options.title); }, children: "Copy" }),
              h(ui.Button, { variant: "contrast", autofocus: true, onClick: () => dialog.close(), children: "Close" }),
            ];
          },
        }),
      );
    }

    async function runStatus(verbose = false, targetSession?: MountedSession): Promise<void> {
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const res = parseStatusResponse(await target.client.rpc(AgyRpc).status({ ...(target.sessionID ? { sessionID: target.sessionID } : {}), ...(verbose ? { verbose: true } : {}) }, target.options));
        if (disposed || ctx.signal.aborted) return;
        if (res.block) { quotaSeq.invalidate(); applyBlockTransition(target.serverId, { kind: "state_changed", block: res.block }); }
        const markdown = res.markdown ?? res.summary;
        openModal({ title, size: verbose ? "x-large" : "large", copyText: markdown, renderBody: () => h(ctx.ui.Markdown, { text: markdown }) });
      } catch (err) {
        if (!disposed && !ctx.signal.aborted) showToast(title, formatRpcError(err), "error");
      }
    }

    async function runQuota(targetSession?: MountedSession): Promise<void> {
      const target = resolveTarget(targetSession, ctx.signal);
      const seq = quotaSeq.next();
      try {
        const res = parseQuotaResponse(await target.client.rpc(AgyRpc).quota({}, target.options));
        if (disposed || ctx.signal.aborted) return;
        if (!disposed && quotaSeq.isLatest(seq)) applyServerQuota(target.serverId, res.entries, Date.now(), "manual");
        const formatted = formatQuotaDialogMessage(res.entries, res.text);
        openModal({ title: "Antigravity Quota", size: "large", copyText: formatted, renderBody: () => h(ctx.ui.Code, { content: formatted, language: "text" }) });
      } catch (err) {
        if (disposed || ctx.signal.aborted) return;
        if (!disposed && quotaSeq.isLatest(seq)) applyServerError(target.serverId, err);
        showToast("Antigravity Quota", formatRpcError(err), "error");
      }
    }

    async function runRefresh(targetSession?: MountedSession): Promise<void> {
      const target = resolveTarget(targetSession, ctx.signal);
      if (!target.sessionID) {
        showToast("Antigravity: Refresh ACP session", "Open a session first to refresh its Antigravity ACP session.", "default", { icon: "warning" });
        return;
      }
      try {
        await target.client.rpc(AgyRpc).reset({ sessionID: target.sessionID }, target.options);
        if (disposed || ctx.signal.aborted) return;
        updateGuiState((d) => { d.settingsNeedsRefresh = false; });
        showToast("Antigravity ACP session refreshed", "Your OpenCode chat history is preserved; the next message will start a fresh ACP session with recent chat context carried over (up to 64 KB).", "success");
      } catch (err) {
        if (!disposed && !ctx.signal.aborted) showToast("Antigravity: Refresh ACP session", formatRpcError(err), "error");
      }
    }

    async function runCheckForUpdates(options: { readonly manual: boolean; readonly session?: MountedSession }): Promise<void> {
      const target = resolveTarget(options.session, ctx.signal);
      const locInput = target.directory ? { location: { directory: target.directory } } : undefined;
      const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined;
      await runAgyUpdateFlow(
        {
          isAborted: () => disposed || ctx.signal.aborted,
          getStatus: () => updateStatus,
          setStatus: (s) => { updateStatus = s; updateGuiState((d) => { d.updateStatus = s; }); },
          setUpdateAvailable: (a) => updateGuiState((d) => { d.updateAvailable = a; }),
          listPlugins: () => target.client.plugin.list(locInput, reqOpts),
          checkPlugin: (t) => target.client.plugin.check({ ...(locInput ?? {}), target: t }, reqOpts),
          updatePlugin: (t) => target.client.plugin.update({ ...(locInput ?? {}), targets: [t] }, reqOpts),
          recordLastCheckedAt: (nowMs) => setUpdatePrefs({ lastCheckedAt: nowMs }),
          showInfo: (desc) => showToast("Antigravity Updates", desc),
          showAutoUpdateAvailable: (v) =>
            showToast("Antigravity Update Available", formatUpdateAvailableMessage(v), "default", {
              duration: 10_000,
              actions: [{ label: "Install update", run: () => { void runCheckForUpdates({ manual: true, session: options.session }); } }],
            }),
          confirmInstall: (v) =>
            ctx.dialogs.confirm({ title: "Antigravity Update Available", description: `${formatUpdateAvailableMessage(v)} OpenCode will download the update and reload the plugin.`, confirm: "Install update", cancel: "Later" }),
          showUpdating: () => {
            const loading = showToast("Updating opencode-agy-client", "Downloading and installing update...", "loading", { persistent: true });
            return () => loading.dismiss();
          },
          showUpdated: () => showToast("Antigravity Updated", "opencode-agy-client updated. Reload or restart OpenCode Desktop if needed for GUI changes.", "success"),
          showError: (desc) => showToast("Antigravity Updates", desc, "error"),
        },
        options,
      );
    }

    function toggleAutoUpdateCheck(): void {
      const next = !getUpdatePrefs().autoCheck;
      setUpdatePrefs({ autoCheck: next });
      showToast("Antigravity Updates", next ? "Automatic update checks enabled (checks every 24h)." : "Automatic update checks disabled.");
      const target = resolveSettingsTarget(undefined, ctx.signal);
      void target.client.rpc(AgyRpc).updateSettings({ updates: { autoCheck: next } }, target.options).then((raw) => {
        if (disposed || ctx.signal.aborted) return;
        const parsed = parseSettingsChangedEvent(raw);
        if (parsed) applySettingsSnapshot(parsed);
      }).catch(() => undefined);
    }

    stopActiveSettingsSubscription = keyedConnection(
      () => resolveGuiSettingsServerConnection(ctx.sessions.current(), ctx.servers, ctx.client),
      (conn, sub) => {
        callStop(stopActiveSettingsSubscription);
        activeSettingsConnection = conn;
        const unsubRpc = subscribeAgyRpcEvents(conn.data, {
          onSettingsChanged: (event) => { if (!sub.signal.aborted) applySettingsSnapshot(event, { requiresRefresh: event.requiresRefresh }); },
          onStateChanged: (block) => {
            if (sub.signal.aborted) return;
            quotaSeq.invalidate();
            const tr = applyBlockTransition(conn.serverId, { kind: "state_changed", block });
            if (tr.notice) showToast(tr.notice.title, tr.notice.message, tr.notice.transition === "blocked" ? (block.kind === "tos_disabled" ? "error" : "default") : "success");
            if (tr.resumed && isQuotaPillEnabled()) bumpRefreshTick();
          },
          onSessionReset: (payload) => {
            if (sub.signal.aborted) return;
            const sid = serverIdForSessionID(payload.sessionID) ?? conn.serverId;
            clearServerQuotaState(sid);
            if (sid === conn.serverId) bumpRefreshTick();
            showToast("Antigravity", SESSION_RESET_TOAST_MESSAGE);
          },
        });
        const unsubReconn = subscribeServerReconnect(conn.data, () => {
          if (!sub.signal.aborted) void fetchSettings(conn, { silent: true, signal: sub.signal });
        });
        void fetchSettings(conn, { silent: true, signal: sub.signal });
        return () => { unsubRpc(); unsubReconn(); };
      },
    );

    const COMMAND_RUNNERS: Record<string, () => void | Promise<void>> = {
      status: () => runStatus(false), "status.verbose": () => runStatus(true), quota: () => runQuota(),
      refresh: () => runRefresh(), "update.check": () => runCheckForUpdates({ manual: true }), "update.auto": () => toggleAutoUpdateCheck(),
    };
    for (const d of AGY_COMMAND_DESCRIPTORS) {
      ctx.add(Command, {
        id: d.id, group: "Antigravity", description: d.description, keywords: d.keywords, section: d.section,
        get title() { return d.id === "update.auto" ? (getUpdatePrefs().autoCheck ? AUTO_UPDATE_COMMAND_TITLES.on : AUTO_UPDATE_COMMAND_TITLES.off) : d.title; },
        get enabled() { return isCommandsEnabled(); },
        run: COMMAND_RUNNERS[d.id]!,
      });
    }

    const activeAgySession = () => {
      const s = ctx.sessions.current();
      return s && ctx.screen.current()?.composer.model()?.providerID === GUI_PROVIDER_ID ? s : undefined;
    };

    let lastQuotaRequest: GuiQuotaRequest | undefined;
    function currentQuotaRequest(): GuiQuotaRequest | undefined {
      if (!isQuotaPillEnabled()) return undefined;
      const session = activeAgySession();
      const conn = resolveGuiServerConnection(session, ctx.servers, ctx.client);
      if (!session || !conn || isBlockActive(guiState.blocks?.[conn.serverId], Date.now())) return undefined;
      const next = resolveGuiQuotaRequest(conn.serverId, resolveGuiSessionDirectory(session), guiState.refreshTick);
      if (lastQuotaRequest && isSameGuiQuotaRequest(lastQuotaRequest, next)) return lastQuotaRequest;
      lastQuotaRequest = next;
      return next;
    }

    const quotaFetch = createLatest(currentQuotaRequest, async (request, signal) => {
      const live = ctx.servers.get(request.serverId);
      if (disposed) return undefined;
      if (live && live.connected !== true) return undefined;
      const serverClient = live?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
      const sig = combineAbortSignals(ctx.signal, signal);
      const options = buildGuiRpcOptions(request.directory, sig);
      const seq = quotaSeq.next();
      try {
        const res = parseQuotaResponse(await serverClient.rpc(AgyRpc).quota({}, options));
        if (disposed || sig?.aborted || !quotaSeq.isLatest(seq)) return undefined;
        const now = Date.now();
        lastQuotaFetchByServer.set(request.serverId, now);
        setServerAlert(request.serverId, undefined, undefined);
        return { serverId: request.serverId, entries: res.entries.map((e) => ({ ...e })), updatedAt: now } satisfies GuiQuotaSnapshot;
      } catch (err) {
        if (!disposed && !sig?.aborted && quotaSeq.isLatest(seq)) applyServerError(request.serverId, err);
        throw err;
      }
    });

    stopActiveSubscription = keyedConnection(
      () => (isQuotaPillEnabled() ? resolveGuiServerConnection(activeAgySession(), ctx.servers, ctx.client) : undefined),
      (conn, sub) => {
        callStop(stopActiveSubscription);
        const syncAfterReconnect = (skipDebounce = false) => {
          if (sub.signal.aborted) return;
          const lastFetch = lastQuotaFetchByServer.get(conn.serverId) ?? 0;
          if (!skipDebounce && lastFetch > 0 && Date.now() - lastFetch < RECONNECT_DEBOUNCE_MS) return;
          void (async () => {
            const raw = await conn.client.rpc(AgyRpc).status({}, { signal: sub.signal }).catch(() => undefined);
            if (sub.signal.aborted) return;
            const block = parseStatusResponse(raw).block;
            if (block) {
              quotaSeq.invalidate();
              applyBlockTransition(conn.serverId, { kind: "state_changed", block });
              if (isBlockActive(block, Date.now())) return;
            }
            bumpRefreshTick();
          })();
        };
        const prev = lastClientByServer.get(conn.serverId);
        lastClientByServer.set(conn.serverId, conn.client);
        if (prev !== undefined && prev !== conn.client) syncAfterReconnect(true);

        const unsubRpc = subscribeAgyRpcEvents(conn.data, {
          onQuotaUpdated: (p) => { if (!sub.signal.aborted) { quotaSeq.next(); applyServerQuota(conn.serverId, p.entries, p.updatedAt, "pushed"); } },
        });
        const unsubReconn = subscribeServerReconnect(conn.data, () => syncAfterReconnect(false));
        const timer = setInterval(() => {
          if (sub.signal.aborted) return;
          const live = ctx.servers.get(conn.serverId);
          if (live && live.connected !== true) return;
          if (!isBlockActive(guiState.blocks?.[conn.serverId], Date.now())) bumpRefreshTick();
        }, QUOTA_REFRESH_INTERVAL_MS);
        return () => { clearInterval(timer); unsubRpc(); unsubReconn(); };
      },
    );

    ctx.add(ComposerPill, {
      id: "quota",
      show(input) {
        if (!isQuotaPillEnabled()) return undefined;
        const model = input.screen.composer.model();
        if (model?.providerID !== GUI_PROVIDER_ID) return undefined;
        const session = input.session;
        const serverId = session.server.id;
        const isActive = activeAgySession()?.server.id === serverId;
        const now = Date.now();
        const block = guiState.blocks?.[serverId];
        const expired = block?.kind === "cooldown" && !isBlockActive(block, now);
        const liveError = isActive && quotaFetch.error !== undefined ? formatRpcError(quotaFetch.error) : undefined;
        const alert = (expired ? undefined : guiState.alerts?.[serverId]) ?? liveError;
        return buildComposerPillView({
          providerID: model.providerID, modelID: model.modelID, idleIcon: agyIcon,
          entries: selectServerQuotaEntries(serverId, quotaFetch.latest, guiState.manualQuotas?.[serverId], guiState.pushedQuotas?.[serverId]),
          ...(block ? { block } : {}), ...(alert ? { alert } : {}),
          loading: isActive && quotaFetch.loading, hasError: Boolean(alert) || (isActive && quotaFetch.error !== undefined),
          updateAvailable: Boolean(guiState.updateAvailable), nowMs: now,
          actions: {
            showStatus: () => void runStatus(false, session), showVerboseStatus: () => void runStatus(true, session),
            showQuota: () => void runQuota(session),
            showQuotaColors: () => openModal({ title: "Antigravity Quota Colors", size: "large", copyText: QUOTA_COLOR_LEGEND, renderBody: () => h(ctx.ui.Code, { content: QUOTA_COLOR_LEGEND, language: "text" }) }),
            refreshSession: () => void runRefresh(session),
            checkForUpdates: () => void runCheckForUpdates({ manual: true, session }),
          },
        });
      },
    });

    ctx.add(SettingsPage, {
      id: AGY_SETTINGS_PAGE_ID,
      title: "Antigravity",
      icon: agyIcon,
      entries: AGY_SETTINGS_SEARCH_ENTRIES,
      render() {
        const ui = ctx.ui;
        if (!guiState.settingsSnapshot && !guiState.settingsLoading) void fetchSettings(undefined, { silent: false });

        const section = (title: string, children: () => unknown) => h(ui.SettingsSection, { title, get children() { return children(); } });
        const infoRow = (opts: { id?: string; title: string; description?: string | (() => string); children?: () => unknown }) =>
          h(ui.SettingsRow, {
            ...(opts.id !== undefined ? { id: opts.id } : {}),
            title: opts.title,
            ...(opts.description !== undefined ? { get description() { return typeof opts.description === "function" ? opts.description() : opts.description!; } } : {}),
            ...(opts.children ? { get children() { return opts.children!(); } } : {}),
          });
        const renderQuotaBridgeValidation = (message: () => string) =>
          h((props: { message: () => string }) => { const t = props.message().trim(); return t ? infoRow({ title: t }) : []; }, { message });

        const controlRow = (spec: AgySettingsControlSpec, eff: AgySettingsSnapshot["effective"]) =>
          infoRow({
            id: spec.id, title: spec.title, description: spec.description,
            children: () =>
              spec.kind === "switch"
                ? h(ui.Switch, {
                    label: spec.title, hideLabel: true,
                    get checked() { return Boolean(spec.read(eff)); },
                    get disabled() { return guiState.settingsSaving; },
                    onChange: (checked: boolean) => { void commitSettings({ patch: spec.patch(checked) }); },
                  })
                : h(ui.Select<string>, {
                    label: spec.title,
                    options: (spec.options ?? []).map((o) => ({ value: o.value, label: o.label })) as readonly UiSelectOption<string>[],
                    get value() { return spec.readSelect?.(eff); },
                    get disabled() { return guiState.settingsSaving; },
                    onChange: (val: string) => { if (spec.patchSelect) void commitSettings({ patch: spec.patchSelect(val) }); },
                  }),
          });

        const renderMcpRows = (scope: "codeMode" | "mcpForward", snap: AgySettingsSnapshot) => {
          const allow = scope === "codeMode" ? snap.effective.codeMode.mcpAllow : snap.effective.mcpForward.allow;
          const deny = scope === "codeMode" ? snap.effective.codeMode.mcpDeny : snap.effective.mcpForward.deny;
          const rows = buildMcpServerRows(snap.availableMcpServers, allow, deny, scope);
          if (rows.length === 0) {
            return [infoRow({
              title: "No OpenCode MCP servers detected",
              description: scope === "codeMode" ? "Configure MCP servers in OpenCode to control Code Mode read-only proxying." : "Configure MCP servers in OpenCode to control ACP session forwarding.",
            })];
          }
          const scopeLabel = scope === "codeMode" ? "Code Mode" : "ACP Forward";
          const commitMode = (name: string, mode: McpServerAccessMode) => {
            const next = applyMcpServerMode(allow, deny, name, mode);
            void commitSettings({ patch: scope === "codeMode" ? { codeMode: { mcpAllow: next.allow, mcpDeny: next.deny } } : { mcpForward: { allow: next.allow, deny: next.deny } } });
          };
          return rows.map((row) =>
            infoRow({
              title: row.name, description: row.description,
              children: () =>
                !row.available
                  ? h(ui.Button, { variant: "ghost", size: "small", icon: "trash", get disabled() { return guiState.settingsSaving; }, onClick: () => commitMode(row.name, "default"), children: "Remove" })
                  : h(ui.Select<McpServerAccessMode>, {
                      label: `${row.name} (${scopeLabel})`, options: MCP_ACCESS_SELECT_OPTIONS, value: row.mode,
                      get disabled() { return guiState.settingsSaving || (!row.eligible && row.mode === "default"); },
                      onChange: (mode: McpServerAccessMode) => commitMode(row.name, mode),
                    }),
            }),
          );
        };

        return h(ui.SettingsLayout, {
          title: "Antigravity",
          description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings. Saved settings take precedence over built-in defaults.",
          actions: [
            h(ui.Button, { variant: "neutral", size: "small", icon: "refresh", get busy() { return guiState.settingsLoading; }, get disabled() { return guiState.settingsSaving; }, onClick: () => { void fetchSettings(undefined, { silent: false }); }, children: "Refresh" }),
            h(ui.Button, { variant: "danger", size: "small", icon: "reset", get disabled() { return guiState.settingsSaving || countSettingsOverrides(guiState.settingsSnapshot?.overrides) === 0; }, onClick: () => { void commitSettings({ reset: true }); }, children: "Reset all" }),
          ],
          get children() {
            const snap = guiState.settingsSnapshot;
            if (!snap) {
              return section("Status", () =>
                guiState.settingsError
                  ? infoRow({ title: "Unable to load Antigravity settings", description: guiState.settingsError, children: () => h(ui.Button, { variant: "neutral", icon: "refresh", onClick: () => { void fetchSettings(undefined, { silent: false }); }, children: "Retry" }) })
                  : infoRow({ title: "Loading Antigravity settings…", description: "Loading Antigravity settings and available MCP servers.", children: () => h(ui.Loader, { size: "small" }) }),
              );
            }

            const { effective, overrides, quotaBridgeToken: tokenInfo, quotaBridgePort: portInfo } = snap;
            const overrideCount = countSettingsOverrides(overrides);
            const controlsFor = (sec: AgySettingsControlSpec["section"]) => AGY_SETTINGS_CONTROL_ROWS.filter((c) => c.section === sec).map((c) => controlRow(c, effective));
            const byId = (id: string) => controlRow(AGY_SETTINGS_CONTROL_ROWS.find((c) => c.rowId === id)!, effective);

            const bridgeField = (o: {
              id: string; title: string; description: () => string; readOnly: boolean; readOnlyPlaceholder: string; placeholder: string;
              password?: boolean; getDraft: () => string; setDraft: (v: string) => void;
              validate: (raw: string) => { readonly ok: boolean; readonly message?: string }; onSave: () => void; onClear?: () => void;
            }) => {
              const errMsg = () => {
                if (o.readOnly || !o.getDraft().trim()) return "";
                const r = o.validate(o.getDraft());
                return "message" in r && r.message ? r.message : "";
              };
              return [
                infoRow({
                  id: o.id, title: o.title, description: o.description,
                  children: () =>
                    o.readOnly
                      ? h(ui.TextInput, { label: o.title, ...(o.password ? { type: "password" } : {}), value: "", placeholder: o.readOnlyPlaceholder, disabled: true, onInput: () => {} })
                      : [
                          h(ui.TextInput, {
                            label: o.title, ...(o.password ? { type: "password" } : {}), get value() { return o.getDraft(); }, placeholder: o.placeholder,
                            get disabled() { return guiState.settingsSaving; }, get invalid() { return Boolean(errMsg()); }, onInput: o.setDraft, onSubmit: o.onSave,
                          }),
                          h(ui.Button, { variant: "contrast", size: "small", get disabled() { return guiState.settingsSaving || !o.validate(o.getDraft()).ok; }, onClick: o.onSave, children: "Save" }),
                          ...(o.onClear ? [h(ui.Button, { variant: "neutral", size: "small", get disabled() { return guiState.settingsSaving; }, onClick: o.onClear, children: "Clear" })] : []),
                        ],
                }),
                renderQuotaBridgeValidation(errMsg),
              ];
            };

            const sections: unknown[] = [];
            if (guiState.settingsError || guiState.settingsNeedsRefresh || snap.legacyOptionsNotice) {
              sections.push(section("Notice", () => {
                const rows: unknown[] = [];
                if (snap.legacyOptionsNotice) rows.push(infoRow({ title: "Old opencode.json(c) options", description: snap.legacyOptionsNotice }));
                if (guiState.settingsError) rows.push(infoRow({ title: "Settings error", description: guiState.settingsError }));
                if (guiState.settingsNeedsRefresh) {
                  const active = ctx.sessions.current();
                  rows.push(infoRow({
                    title: "Active ACP sessions need refresh",
                    description: "Bridge, MCP, or authentication settings changed. New ACP sessions pick them up automatically; run /agy-refresh for active sessions.",
                    children: () => active ? h(ui.Button, { variant: "contrast", size: "small", icon: "refresh", onClick: () => { void runRefresh(active); }, children: "Refresh active session" }) : undefined,
                  }));
                }
                return rows;
              }));
            }

            sections.push(
              section("Desktop & TUI", () => controlsFor("desktop-tui")),
              section("Updates", () => [
                ...controlsFor("updates"),
                infoRow({
                  id: "agy-updates-check-now", title: "Check for updates",
                  description: () => updateStatus === "checking" ? "Checking npm for updates…" : updateStatus === "updating" ? "Installing opencode-agy-client update…" : "Check npm for a newer opencode-agy-client release.",
                  children: () => h(ui.Button, { variant: "neutral", size: "small", icon: "refresh", get disabled() { return guiState.updateStatus !== "idle"; }, onClick: () => { void runCheckForUpdates({ manual: true }); }, children: "Check now" }),
                }),
              ]),
              section("Bridges & Authentication", () => controlsFor("bridges")),
              section("Code Mode MCP Access", () => renderMcpRows("codeMode", snap)),
              section("ACP MCP Forwarding", () => [byId("mcpForward.enabled"), ...renderMcpRows("mcpForward", snap)]),
              section("Quota Bridge", () => [
                byId("quotaBridge.enabled"),
                ...bridgeField({
                  id: "agy-quota-bridge-port", title: "Quota bridge port", description: () => formatQuotaBridgePortDescription(portInfo),
                  readOnly: portInfo.readOnly, readOnlyPlaceholder: portInfo.port > 0 ? String(portInfo.port) : "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT)",
                  placeholder: portInfo.port > 0 ? `${portInfo.port} (saved)` : "0 = Auto (OS-assigned)",
                  getDraft: currentPortDraft, setDraft: (v) => updateGuiState((d) => { d.portDraft = v; }),
                  validate: validateQuotaBridgePortInput, onSave: () => { void saveQuotaBridgeField("port"); },
                }),
                ...bridgeField({
                  id: "agy-quota-bridge-token", title: "Quota bridge access token", description: () => formatQuotaBridgeTokenDescription(tokenInfo),
                  readOnly: tokenInfo.readOnly, readOnlyPlaceholder: tokenInfo.masked ?? "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)",
                  placeholder: "Enter new token (32+ chars)", password: true,
                  getDraft: () => guiState.tokenDraft, setDraft: (v) => updateGuiState((d) => { d.tokenDraft = v; }),
                  validate: validateQuotaBridgeTokenInput, onSave: () => { void saveQuotaBridgeField("token"); },
                  ...(overrides.quotaBridge?.hasTokenOverride === true ? { onClear: () => { void commitSettings({ patch: { quotaBridge: { token: null } }, clearTokenDraft: true, successMessage: "Quota bridge token cleared." }); } } : {}),
                }),
              ]),
              section("Reset", () => infoRow({
                id: "agy-settings-reset", title: "Reset Antigravity settings",
                description: () => overrideCount > 0 ? `Clear ${overrideCount} saved setting${overrideCount === 1 ? "" : "s"} and revert to built-in defaults.` : "No saved settings; currently using built-in defaults.",
                children: () => h(ui.Button, { variant: "danger", size: "small", icon: "reset", disabled: guiState.settingsSaving || overrideCount === 0, onClick: () => { void commitSettings({ reset: true }); }, children: "Reset all settings" }),
              })),
            );
            return sections;
          },
        });
      },
    });

    if (shouldRunAutoUpdateCheck(getUpdatePrefs(), Date.now())) {
      cancelAutoUpdateCheck = scheduleAutoUpdateCheck({
        shouldCheck: () => shouldRunAutoUpdateCheck(getUpdatePrefs(), Date.now()),
        run: () => { void runCheckForUpdates({ manual: false }); },
        isDisposed: () => disposed || ctx.signal.aborted,
      });
    }

    return () => {
      disposed = true;
      quotaSeq.invalidate();
      cancelAutoUpdateCheck?.();
      cancelAutoUpdateCheck = undefined;
      updateGuiState((d) => { d.tokenDraft = ""; d.portDraft = ""; });
      callStop(stopActiveSettingsSubscription);
      activeSettingsConnection = undefined;
      callStop(stopActiveSubscription);
    };
  },
});

/// <reference path="./solid-js.d.ts" />
import {
  Command,
  ComposerPill,
  Plugin,
  SettingsPage,
  Store,
  createKeyed,
  createLatest,
  type MountedSession,
  type UiSelectOption,
} from "@opencode/plugin/gui";
import { Schema } from "effect";
import { createComponent } from "solid-js";
import { AgyRpc, type AgyBlockState, type AgySettingsSnapshot, type AgyUpdateSettingsInput } from "./rpc.js";
import {
  AGY_COMMAND_DESCRIPTORS,
  AGY_SETTINGS_CONTROL_ROWS,
  AGY_SETTINGS_PAGE_ID,
  AGY_SETTINGS_SEARCH_ENTRIES,
  AUTO_UPDATE_COMMAND_TITLES,
  GUI_PROVIDER_ID,
  MCP_ACCESS_SELECT_OPTIONS,
  applyMcpServerMode,
  buildComposerPillView,
  buildGuiRpcOptions,
  buildMcpServerRows,
  combineAbortSignals,
  formatQuotaBridgePortDescription,
  formatQuotaBridgeTokenDescription,
  isSameGuiQuotaRequest,
  isSameGuiServerConnection,
  parseQuotaResponse,
  parseStatusResponse,
  resolveGuiQuotaRequest,
  resolveGuiRpcTarget,
  resolveGuiServerConnection,
  resolveGuiSessionDirectory,
  resolveGuiSettingsServerConnection,
  selectServerQuotaEntries,
  type AgySettingsControlSpec,
  type GuiQuotaRequest,
  type GuiQuotaSnapshot,
  type GuiServerConnection,
  type McpServerAccessMode,
} from "./gui-helpers.js";
import {
  QUOTA_REFRESH_INTERVAL_MS,
  SESSION_RESET_TOAST_MESSAGE,
  countSettingsOverrides,
  createQuotaSequenceGuard,
  extractBlockStateFromRpcError,
  formatQuotaDialogMessage,
  formatRpcError,
  formatSettingsError,
  formatUpdateAvailableMessage,
  isBlockActive,
  nextBlockAlertState,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  runAgyUpdateFlow,
  scheduleAutoUpdateCheck,
  shouldRunAutoUpdateCheck,
  subscribeAgyRpcEvents,
  subscribeServerReconnect,
  validateQuotaBridgePortInput,
  validateQuotaBridgeTokenInput,
  type BlockAlertTransition,
  type PluginUpdatePrefs,
  type PluginUpdateStatus,
} from "./tui-helpers.js";

const RECONNECT_DEBOUNCE_MS = 2_000;

const AGY_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
  'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
  '<ellipse cx="8" cy="8" rx="6.3" ry="3.15" transform="rotate(-30 8 8)"/>' +
  '<circle cx="8" cy="8" r="2.25"/>' +
  "</svg>";

const UpdatePrefsSchema = Schema.Struct({
  autoCheck: Schema.Boolean,
  lastCheckedAt: Schema.Number,
});

type SettingsCommit =
  | {
      readonly patch: AgyUpdateSettingsInput;
      readonly clearTokenDraft?: boolean;
      readonly clearPortDraft?: boolean;
      readonly successMessage?: string;
    }
  | { readonly reset: true };

type DescriptionSource = string | (() => string);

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
        refreshTick: 0,
        manualQuotas: {},
        pushedQuotas: {},
        blocks: {},
        alerts: {},
        updateAvailable: false,
        updateStatus: "idle",
        effectiveGui: { quotaPill: true, commands: true },
        settingsSnapshot: undefined,
        settingsLoading: false,
        settingsSaving: false,
        settingsError: undefined,
        settingsNeedsRefresh: false,
        tokenDraft: "",
        portDraft: "",
      },
    });

    let autoCheckOverride: boolean | undefined;
    let updateStatus: PluginUpdateStatus = "idle";
    let cancelAutoUpdateCheck: (() => void) | undefined;
    const lastQuotaFetchByServer = new Map<string, number>();
    const lastClientByServer = new Map<string, unknown>();
    const quotaSeq = createQuotaSequenceGuard();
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

    function setUpdatePrefs(patch: Partial<PluginUpdatePrefs>): void {
      if (typeof patch.autoCheck === "boolean") autoCheckOverride = patch.autoCheck;
      if (patch.autoCheck === false && cancelAutoUpdateCheck !== undefined) {
        cancelAutoUpdateCheck();
        cancelAutoUpdateCheck = undefined;
      }
      ctx.stores.updatePrefs.update((draft) => {
        if (typeof patch.autoCheck === "boolean") draft.autoCheck = patch.autoCheck;
        if (typeof patch.lastCheckedAt === "number") draft.lastCheckedAt = patch.lastCheckedAt;
        return undefined;
      });
    }

    function serverIdForSessionID(sessionID: string | undefined): string | undefined {
      if (!sessionID) return undefined;
      const id = ctx.sessions.list().find((e) => e.id === sessionID)?.server?.id;
      return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
    }

    function applyBlockAlert(serverId: string, transition: BlockAlertTransition): void {
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (transition.block.kind === "none") delete draft.blocks[serverId];
        else draft.blocks[serverId] = transition.block;
        if (transition.alert === "") delete draft.alerts[serverId];
        else draft.alerts[serverId] = transition.alert;
      });
    }

    function clearServerQuotaState(serverId: string): void {
      lastQuotaFetchByServer.delete(serverId);
      applyBlockAlert(serverId, nextBlockAlertState({ block: guiState.blocks?.[serverId], alert: guiState.alerts?.[serverId] }, { kind: "session_reset" }));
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
      applyBlockAlert(serverId, nextBlockAlertState({ block: guiState.blocks?.[serverId], alert: guiState.alerts?.[serverId] }, { kind: "quota_updated" }));
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        const snapshot: GuiQuotaSnapshot = { serverId, entries: entries.map((e) => ({ ...e })), updatedAt };
        if (source === "manual") draft.manualQuotas[serverId] = snapshot;
        else draft.pushedQuotas[serverId] = snapshot;
      });
    }

    function applyServerBlock(serverId: string, block: AgyBlockState): void {
      quotaSeq.invalidate();
      applyBlockAlert(serverId, nextBlockAlertState({ block: guiState.blocks?.[serverId], alert: guiState.alerts?.[serverId] }, { kind: "state_changed", block }));
    }

    function applyServerError(serverId: string, err: unknown): void {
      const block = extractBlockStateFromRpcError(err);
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (block.kind === "cooldown" || block.kind === "tos_disabled") draft.blocks[serverId] = block;
        else delete draft.blocks[serverId];
        draft.alerts[serverId] = block.message;
      });
    }

    function applySettingsSnapshot(
      snapshot: AgySettingsSnapshot,
      options?: { readonly requiresRefresh?: boolean; readonly clearTokenDraft?: boolean; readonly clearPortDraft?: boolean },
    ): void {
      setUpdatePrefs({ autoCheck: snapshot.effective.updates.autoCheck });
      updateGuiState((draft) => {
        draft.settingsSnapshot = snapshot;
        draft.settingsError = undefined;
        draft.effectiveGui = { quotaPill: snapshot.effective.gui.quotaPill, commands: snapshot.effective.gui.commands };
        if (options?.requiresRefresh) draft.settingsNeedsRefresh = true;
        if (options?.clearTokenDraft) draft.tokenDraft = "";
        if (options?.clearPortDraft) draft.portDraft = "";
      });
    }

    const callStop = (stop: (() => void) | undefined) => {
      if (!stop) return;
      try { stop(); } catch {}
    };

    function keyedConnection(
      source: () => GuiServerConnection | undefined,
      start: (conn: GuiServerConnection, subController: AbortController) => () => void,
    ): () => void {
      let stopActive: (() => void) | undefined;
      const stop = () => {
        const active = stopActive;
        stopActive = undefined;
        callStop(active);
      };
      createKeyed(
        source,
        (conn: GuiServerConnection) => {
          const subController = new AbortController();
          const onAbort = () => subController.abort();
          ctx.signal.addEventListener("abort", onAbort, { once: true });
          const stopHandlers = start(conn, subController);
          stopActive = () => {
            ctx.signal.removeEventListener("abort", onAbort);
            subController.abort();
            stopHandlers();
          };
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
      const combinedSignal = combineAbortSignals(ctx.signal, options?.signal);
      if (combinedSignal?.aborted) return undefined;
      if (!options?.silent) updateGuiState((draft) => { draft.settingsLoading = true; draft.settingsError = undefined; });
      const target = resolveSettingsTarget(conn, combinedSignal);
      try {
        const parsed = parseSettingsSnapshot(await target.client.rpc(AgyRpc).getSettings({}, target.options));
        if (combinedSignal?.aborted || ctx.signal.aborted) return undefined;
        if (!parsed) {
          if (!options?.silent) updateGuiState((draft) => { draft.settingsError = "Received an invalid settings response from the Antigravity server."; });
          return undefined;
        }
        applySettingsSnapshot(parsed);
        return parsed;
      } catch (err) {
        if (combinedSignal?.aborted || ctx.signal.aborted) return undefined;
        if (!options?.silent) {
          const msg = formatSettingsError(err);
          updateGuiState((draft) => { draft.settingsError = msg; });
        }
        return undefined;
      } finally {
        if (!options?.silent && !ctx.signal.aborted) updateGuiState((draft) => { draft.settingsLoading = false; });
      }
    }

    async function commitSettings(request: SettingsCommit): Promise<boolean> {
      if (ctx.signal.aborted || guiState.settingsSaving) return false;
      if ("reset" in request) {
        const confirmed = await ctx.dialogs.confirm({
          title: "Reset Antigravity settings?",
          description: "This clears all saved settings and reverts to built-in defaults.",
          confirm: "Reset all settings",
          cancel: "Cancel",
          danger: true,
        });
        if (ctx.signal.aborted || !confirmed) return false;
      }
      const target = resolveSettingsTarget(undefined, ctx.signal);
      const rpc = target.client.rpc(AgyRpc);
      updateGuiState((draft) => { draft.settingsSaving = true; draft.settingsError = undefined; });
      try {
        const raw = "reset" in request ? await rpc.resetSettings({}, target.options) : await rpc.updateSettings(request.patch, target.options);
        if (ctx.signal.aborted) return false;
        const parsed = parseSettingsChangedEvent(raw);
        if (!parsed) throw new Error("Received an invalid settings response from the Antigravity server.");
        applySettingsSnapshot(parsed, {
          requiresRefresh: parsed.requiresRefresh,
          clearTokenDraft: "reset" in request ? true : request.clearTokenDraft,
          clearPortDraft: "reset" in request ? true : request.clearPortDraft,
        });
        if ("reset" in request) {
          ctx.toast.show({
            title: "Antigravity Settings Reset",
            description: parsed.requiresRefresh
              ? "Saved settings cleared. Run /agy-refresh in active sessions to apply bridge and MCP changes."
              : "All saved settings were reset.",
            variant: "success",
          });
        } else if (parsed.requiresRefresh) {
          ctx.toast.show({
            title: "Antigravity Settings",
            description: "Saved. Changes apply to new ACP sessions — run /agy-refresh in active sessions.",
            variant: "default",
          });
        } else if (request.successMessage) {
          ctx.toast.show({ title: "Antigravity Settings", description: request.successMessage, variant: "success" });
        }
        return true;
      } catch (err) {
        if (ctx.signal.aborted) return false;
        const message = formatSettingsError(err);
        updateGuiState((draft) => { draft.settingsError = message; });
        ctx.toast.show({ title: "Antigravity Settings", description: message, variant: "error" });
        return false;
      } finally {
        if (!ctx.signal.aborted) updateGuiState((draft) => { draft.settingsSaving = false; });
      }
    }

    async function saveQuotaBridgeToken(): Promise<void> {
      const v = validateQuotaBridgeTokenInput(guiState.tokenDraft);
      if (v.ok === false) { updateGuiState((d) => { d.settingsError = v.message; }); return; }
      await commitSettings({ patch: { quotaBridge: { token: v.token } }, clearTokenDraft: true, successMessage: "Quota bridge token saved." });
    }

    async function saveQuotaBridgePort(): Promise<void> {
      const v = validateQuotaBridgePortInput(currentPortDraft());
      if (v.ok === false) { updateGuiState((d) => { d.settingsError = v.message; }); return; }
      await commitSettings({
        patch: { quotaBridge: { port: v.port } },
        clearPortDraft: true,
        successMessage: v.port === null ? "Quota bridge port set to Auto." : "Quota bridge port saved.",
      });
    }

    async function copyToClipboard(text: string, title: string): Promise<void> {
      try {
        await ctx.system.copy(text);
        if (!ctx.signal.aborted) ctx.toast.show({ title, description: "Copied to clipboard.", variant: "success" });
      } catch (err) {
        if (!ctx.signal.aborted) ctx.toast.show({ title, description: formatRpcError(err), variant: "error" });
      }
    }

    function openModal(options: { readonly title: string; readonly size: "large" | "x-large"; readonly copyText: string; readonly renderBody: () => unknown }): void {
      const ui = ctx.ui;
      ctx.dialogs.open((dialog) =>
        createComponent(ui.Dialog, {
          title: options.title,
          size: options.size,
          get children() { return options.renderBody(); },
          get footer() {
            return [
              createComponent(ui.Button, { variant: "neutral", icon: "copy", onClick: () => { void copyToClipboard(options.copyText, options.title); }, children: "Copy" }),
              createComponent(ui.Button, { variant: "contrast", autofocus: true, onClick: () => dialog.close(), children: "Close" }),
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
        if (ctx.signal.aborted) return;
        if (res.block) applyServerBlock(target.serverId, res.block);
        const markdown = res.markdown ?? res.summary;
        openModal({ title, size: verbose ? "x-large" : "large", copyText: markdown, renderBody: () => createComponent(ctx.ui.Markdown, { text: markdown }) });
      } catch (err) {
        if (!ctx.signal.aborted) ctx.toast.show({ title, description: formatRpcError(err), variant: "error" });
      }
    }

    async function runQuota(targetSession?: MountedSession): Promise<void> {
      const title = "Antigravity Quota";
      const target = resolveTarget(targetSession, ctx.signal);
      const seq = quotaSeq.next();
      try {
        const res = parseQuotaResponse(await target.client.rpc(AgyRpc).quota({}, target.options));
        if (ctx.signal.aborted) return;
        if (quotaSeq.isLatest(seq)) applyServerQuota(target.serverId, res.entries, Date.now(), "manual");
        const formatted = formatQuotaDialogMessage(res.entries, res.text);
        openModal({ title, size: "large", copyText: formatted, renderBody: () => createComponent(ctx.ui.Code, { content: formatted, language: "text" }) });
      } catch (err) {
        if (ctx.signal.aborted) return;
        if (quotaSeq.isLatest(seq)) applyServerError(target.serverId, err);
        ctx.toast.show({ title, description: formatRpcError(err), variant: "error" });
      }
    }

    async function runRefresh(targetSession?: MountedSession): Promise<void> {
      const title = "Antigravity: Refresh ACP session";
      const target = resolveTarget(targetSession, ctx.signal);
      if (!target.sessionID) {
        ctx.toast.show({ title, description: "Open a session first to refresh its Antigravity ACP session.", icon: "warning", variant: "default" });
        return;
      }
      try {
        await target.client.rpc(AgyRpc).reset({ sessionID: target.sessionID }, target.options);
        if (ctx.signal.aborted) return;
        updateGuiState((draft) => { draft.settingsNeedsRefresh = false; });
        ctx.toast.show({
          title: "Antigravity ACP session refreshed",
          description: "Your OpenCode chat history is preserved; the next message will start a fresh ACP session with recent chat context carried over (up to 64 KB).",
          variant: "success",
        });
      } catch (err) {
        if (!ctx.signal.aborted) ctx.toast.show({ title, description: formatRpcError(err), variant: "error" });
      }
    }

    async function runCheckForUpdates(options: { readonly manual: boolean; readonly session?: MountedSession }): Promise<void> {
      const target = resolveTarget(options.session, ctx.signal);
      const locInput = target.directory ? { location: { directory: target.directory } } : undefined;
      const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined;
      await runAgyUpdateFlow(
        {
          isAborted: () => ctx.signal.aborted,
          getStatus: () => updateStatus,
          setStatus: (s) => {
            updateStatus = s;
            updateGuiState((draft) => { draft.updateStatus = s; });
          },
          setUpdateAvailable: (a) => updateGuiState((draft) => { draft.updateAvailable = a; }),
          listPlugins: () => target.client.plugin.list(locInput, reqOpts),
          checkPlugin: (t) => target.client.plugin.check({ ...(locInput ?? {}), target: t }, reqOpts),
          updatePlugin: (t) => target.client.plugin.update({ ...(locInput ?? {}), targets: [t] }, reqOpts),
          recordLastCheckedAt: (nowMs) => setUpdatePrefs({ lastCheckedAt: nowMs }),
          showInfo: (description) => ctx.toast.show({ title: "Antigravity Updates", description, variant: "default" }),
          showAutoUpdateAvailable: (v) =>
            ctx.toast.show({
              title: "Antigravity Update Available",
              description: formatUpdateAvailableMessage(v),
              variant: "default",
              duration: 10_000,
              actions: [{ label: "Install update", run: () => { void runCheckForUpdates({ manual: true, session: options.session }); } }],
            }),
          confirmInstall: (v) =>
            ctx.dialogs.confirm({
              title: "Antigravity Update Available",
              description: `${formatUpdateAvailableMessage(v)} OpenCode will download the update and reload the plugin.`,
              confirm: "Install update",
              cancel: "Later",
            }),
          showUpdating: () => {
            const loadingToast = ctx.toast.show({ title: "Updating opencode-agy-client", description: "Downloading and installing update...", variant: "loading", persistent: true });
            return () => loadingToast.dismiss();
          },
          showUpdated: () =>
            ctx.toast.show({
              title: "Antigravity Updated",
              description: "opencode-agy-client updated. Reload or restart OpenCode Desktop if needed for GUI changes.",
              variant: "success",
            }),
          showError: (description) => ctx.toast.show({ title: "Antigravity Updates", description, variant: "error" }),
        },
        options,
      );
    }

    function toggleAutoUpdateCheck(): void {
      const next = !getUpdatePrefs().autoCheck;
      setUpdatePrefs({ autoCheck: next });
      ctx.toast.show({
        title: "Antigravity Updates",
        description: next ? "Automatic update checks enabled (checks every 24h)." : "Automatic update checks disabled.",
        variant: "default",
      });
      const target = resolveSettingsTarget(undefined, ctx.signal);
      void target.client.rpc(AgyRpc).updateSettings({ updates: { autoCheck: next } }, target.options).then((raw) => {
        if (ctx.signal.aborted) return;
        const parsed = parseSettingsChangedEvent(raw);
        if (parsed) applySettingsSnapshot(parsed);
      }).catch(() => undefined);
    }

    stopActiveSettingsSubscription = keyedConnection(
      () => resolveGuiSettingsServerConnection(ctx.sessions.current(), ctx.servers, ctx.client),
      (conn, subController) => {
        callStop(stopActiveSettingsSubscription);
        activeSettingsConnection = conn;
        const unsubscribeRpc = subscribeAgyRpcEvents(conn.data, {
          onSettingsChanged: (event) => {
            if (!subController.signal.aborted) applySettingsSnapshot(event, { requiresRefresh: event.requiresRefresh });
          },
          onStateChanged: (block) => {
            if (subController.signal.aborted) return;
            const transition = nextBlockAlertState({ block: guiState.blocks?.[conn.serverId], alert: guiState.alerts?.[conn.serverId] }, { kind: "state_changed", block });
            applyServerBlock(conn.serverId, block);
            if (transition.notice) {
              ctx.toast.show({
                title: transition.notice.title,
                description: transition.notice.message,
                variant: transition.notice.transition === "blocked" ? (block.kind === "tos_disabled" ? "error" : "default") : "success",
              });
            }
            if (transition.resumed && isQuotaPillEnabled()) bumpRefreshTick();
          },
          onSessionReset: (payload) => {
            if (subController.signal.aborted) return;
            const resetServerId = serverIdForSessionID(payload.sessionID) ?? conn.serverId;
            clearServerQuotaState(resetServerId);
            if (resetServerId === conn.serverId) bumpRefreshTick();
            ctx.toast.show({ title: "Antigravity", description: SESSION_RESET_TOAST_MESSAGE, variant: "default" });
          },
        });
        const unsubscribeReconnect = subscribeServerReconnect(conn.data, () => {
          if (!subController.signal.aborted) void fetchSettings(conn, { silent: true, signal: subController.signal });
        });
        void fetchSettings(conn, { silent: true, signal: subController.signal });
        return () => {
          unsubscribeRpc();
          unsubscribeReconnect();
        };
      },
    );

    const COMMAND_RUNNERS: Record<string, () => void | Promise<void>> = {
      status: () => runStatus(false),
      "status.verbose": () => runStatus(true),
      quota: () => runQuota(),
      refresh: () => runRefresh(),
      "update.check": () => runCheckForUpdates({ manual: true }),
      "update.auto": () => toggleAutoUpdateCheck(),
    };

    for (const d of AGY_COMMAND_DESCRIPTORS) {
      ctx.add(Command, {
        id: d.id,
        group: "Antigravity",
        description: d.description,
        keywords: d.keywords,
        section: d.section,
        get title() {
          return d.id === "update.auto" ? (getUpdatePrefs().autoCheck ? AUTO_UPDATE_COMMAND_TITLES.on : AUTO_UPDATE_COMMAND_TITLES.off) : d.title;
        },
        get enabled() { return isCommandsEnabled(); },
        run: COMMAND_RUNNERS[d.id]!,
      });
    }

    const activeAgySession = () => {
      const s = ctx.sessions.current();
      const model = ctx.screen.current()?.composer.model();
      return s && model?.providerID === GUI_PROVIDER_ID ? s : undefined;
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
      if (live && live.connected !== true) return undefined;
      const serverClient = live?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
      const combinedSignal = combineAbortSignals(ctx.signal, signal);
      const options = buildGuiRpcOptions(request.directory, combinedSignal);
      const seq = quotaSeq.next();
      try {
        const res = parseQuotaResponse(await serverClient.rpc(AgyRpc).quota({}, options));
        if (combinedSignal?.aborted || !quotaSeq.isLatest(seq)) return undefined;
        const now = Date.now();
        lastQuotaFetchByServer.set(request.serverId, now);
        updateGuiState((draft) => {
          draft.blocks ??= {};
          draft.alerts ??= {};
          delete draft.blocks[request.serverId];
          delete draft.alerts[request.serverId];
        });
        return { serverId: request.serverId, entries: res.entries.map((e) => ({ ...e })), updatedAt: now } satisfies GuiQuotaSnapshot;
      } catch (err) {
        if (!combinedSignal?.aborted && quotaSeq.isLatest(seq)) applyServerError(request.serverId, err);
        throw err;
      }
    });

    stopActiveSubscription = keyedConnection(
      () => (isQuotaPillEnabled() ? resolveGuiServerConnection(activeAgySession(), ctx.servers, ctx.client) : undefined),
      (conn, subController) => {
        callStop(stopActiveSubscription);
        const syncAfterReconnect = (skipDebounce = false) => {
          if (subController.signal.aborted) return;
          const lastFetch = lastQuotaFetchByServer.get(conn.serverId) ?? 0;
          if (!skipDebounce && lastFetch > 0 && Date.now() - lastFetch < RECONNECT_DEBOUNCE_MS) return;
          void (async () => {
            const raw = await conn.client.rpc(AgyRpc).status({}, { signal: subController.signal }).catch(() => undefined);
            if (subController.signal.aborted) return;
            const block = parseStatusResponse(raw).block;
            if (block) {
              applyServerBlock(conn.serverId, block);
              if (isBlockActive(block, Date.now())) return;
            }
            bumpRefreshTick();
          })();
        };
        const prev = lastClientByServer.get(conn.serverId);
        lastClientByServer.set(conn.serverId, conn.client);
        if (prev !== undefined && prev !== conn.client) syncAfterReconnect(true);

        const unsubscribeRpc = subscribeAgyRpcEvents(conn.data, {
          onQuotaUpdated: (p) => { if (!subController.signal.aborted) { quotaSeq.next(); applyServerQuota(conn.serverId, p.entries, p.updatedAt, "pushed"); } },
        });
        const unsubscribeReconnect = subscribeServerReconnect(conn.data, () => syncAfterReconnect(false));
        const timer = setInterval(() => {
          if (subController.signal.aborted) return;
          const live = ctx.servers.get(conn.serverId);
          if (live && live.connected !== true) return;
          if (!isBlockActive(guiState.blocks?.[conn.serverId], Date.now())) bumpRefreshTick();
        }, QUOTA_REFRESH_INTERVAL_MS);
        return () => {
          clearInterval(timer);
          unsubscribeRpc();
          unsubscribeReconnect();
        };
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
        const isActiveServer = activeAgySession()?.server.id === serverId;
        const now = Date.now();
        const block = guiState.blocks?.[serverId];
        const cooldownExpired = block?.kind === "cooldown" && !isBlockActive(block, now);
        const liveError = isActiveServer && quotaFetch.error !== undefined ? formatRpcError(quotaFetch.error) : undefined;
        const alert = (cooldownExpired ? undefined : guiState.alerts?.[serverId]) ?? liveError;
        return buildComposerPillView({
          providerID: model.providerID,
          modelID: model.modelID,
          idleIcon: agyIcon,
          entries: selectServerQuotaEntries(serverId, quotaFetch.latest, guiState.manualQuotas?.[serverId], guiState.pushedQuotas?.[serverId]),
          ...(block ? { block } : {}),
          ...(alert ? { alert } : {}),
          loading: isActiveServer && quotaFetch.loading,
          hasError: Boolean(alert) || (isActiveServer && quotaFetch.error !== undefined),
          updateAvailable: Boolean(guiState.updateAvailable),
          nowMs: now,
          actions: {
            showStatus: () => void runStatus(false, session),
            showVerboseStatus: () => void runStatus(true, session),
            showQuota: () => void runQuota(session),
            refreshSession: () => void runRefresh(session),
            checkForUpdates: () => void runCheckForUpdates({ manual: true, session }),
          },
        });
      },
    });

    const rowDescription = (desc: DescriptionSource) => (typeof desc === "function" ? desc() : desc);

    ctx.add(SettingsPage, {
      id: AGY_SETTINGS_PAGE_ID,
      title: "Antigravity",
      icon: agyIcon,
      entries: AGY_SETTINGS_SEARCH_ENTRIES,
      render() {
        const ui = ctx.ui;
        if (!guiState.settingsSnapshot && !guiState.settingsLoading) void fetchSettings(undefined, { silent: false });

        const section = (title: string, children: () => unknown) =>
          createComponent(ui.SettingsSection, { title, get children() { return children(); } });

        const infoRow = (opts: { id?: string; title: string; description?: DescriptionSource; children?: () => unknown }) =>
          createComponent(ui.SettingsRow, {
            ...(opts.id !== undefined ? { id: opts.id } : {}),
            title: opts.title,
            ...(opts.description !== undefined ? { get description() { return rowDescription(opts.description!); } } : {}),
            ...(opts.children ? { get children() { return opts.children!(); } } : {}),
          });

        const renderQuotaBridgeValidation = (message: () => string) =>
          createComponent((props: { message: () => string }) => {
            const text = props.message().trim();
            return text ? infoRow({ title: text }) : [];
          }, { message });

        const controlRow = (spec: AgySettingsControlSpec, effective: AgySettingsSnapshot["effective"]) => {
          if (spec.kind === "switch") {
            return createComponent(ui.SettingsRow, {
              id: spec.id,
              title: spec.title,
              get description() { return spec.description; },
              get children() {
                return createComponent(ui.Switch, {
                  label: spec.title,
                  hideLabel: true,
                  get checked() { return Boolean(spec.read(effective)); },
                  get disabled() { return guiState.settingsSaving; },
                  onChange: (checked: boolean) => { void commitSettings({ patch: spec.patch(checked) }); },
                });
              },
            });
          }
          return createComponent(ui.SettingsRow, {
            id: spec.id,
            title: spec.title,
            get description() { return spec.description; },
            get children() {
              return createComponent(ui.Select<string>, {
                label: spec.title,
                options: (spec.options ?? []).map((o) => ({ value: o.value, label: o.label })) as readonly UiSelectOption<string>[],
                get value() { return spec.readSelect?.(effective); },
                get disabled() { return guiState.settingsSaving; },
                onChange: (val: string) => { if (spec.patchSelect) void commitSettings({ patch: spec.patchSelect(val) }); },
              });
            },
          });
        };

        const renderMcpRows = (scope: "codeMode" | "mcpForward", snapshot: AgySettingsSnapshot) => {
          const allow = scope === "codeMode" ? snapshot.effective.codeMode.mcpAllow : snapshot.effective.mcpForward.allow;
          const deny = scope === "codeMode" ? snapshot.effective.codeMode.mcpDeny : snapshot.effective.mcpForward.deny;
          const rows = buildMcpServerRows(snapshot.availableMcpServers, allow, deny, scope);
          if (rows.length === 0) {
            return [
              infoRow({
                title: "No OpenCode MCP servers detected",
                description: scope === "codeMode"
                  ? "Configure MCP servers in OpenCode to control Code Mode read-only proxying."
                  : "Configure MCP servers in OpenCode to control ACP session forwarding.",
              }),
            ];
          }
          const scopeLabel = scope === "codeMode" ? "Code Mode" : "ACP Forward";
          const commitMode = (name: string, mode: McpServerAccessMode) => {
            const next = applyMcpServerMode(allow, deny, name, mode);
            const patch: AgyUpdateSettingsInput = scope === "codeMode"
              ? { codeMode: { mcpAllow: next.allow, mcpDeny: next.deny } }
              : { mcpForward: { allow: next.allow, deny: next.deny } };
            void commitSettings({ patch });
          };
          return rows.map((row) =>
            infoRow({
              title: row.name,
              description: row.description,
              children: () =>
                !row.available
                  ? createComponent(ui.Button, {
                      variant: "ghost",
                      size: "small",
                      icon: "trash",
                      get disabled() { return guiState.settingsSaving; },
                      onClick: () => commitMode(row.name, "default"),
                      children: "Remove",
                    })
                  : createComponent(ui.Select<McpServerAccessMode>, {
                      label: `${row.name} (${scopeLabel})`,
                      options: MCP_ACCESS_SELECT_OPTIONS,
                      value: row.mode,
                      get disabled() { return guiState.settingsSaving || (!row.eligible && row.mode === "default"); },
                      onChange: (mode: McpServerAccessMode) => commitMode(row.name, mode),
                    }),
            }),
          );
        };

        return createComponent(ui.SettingsLayout, {
          title: "Antigravity",
          description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings. Saved settings take precedence over built-in defaults.",
          actions: [
            createComponent(ui.Button, {
              variant: "neutral",
              size: "small",
              icon: "refresh",
              get busy() { return guiState.settingsLoading; },
              get disabled() { return guiState.settingsSaving; },
              onClick: () => { void fetchSettings(undefined, { silent: false }); },
              children: "Refresh",
            }),
            createComponent(ui.Button, {
              variant: "danger",
              size: "small",
              icon: "reset",
              get disabled() { return guiState.settingsSaving || countSettingsOverrides(guiState.settingsSnapshot?.overrides) === 0; },
              onClick: () => { void commitSettings({ reset: true }); },
              children: "Reset all",
            }),
          ],
          get children() {
            const snapshot = guiState.settingsSnapshot;
            if (!snapshot) {
              return section("Status", () =>
                guiState.settingsError
                  ? infoRow({
                      title: "Unable to load Antigravity settings",
                      description: guiState.settingsError,
                      children: () => createComponent(ui.Button, { variant: "neutral", icon: "refresh", onClick: () => { void fetchSettings(undefined, { silent: false }); }, children: "Retry" }),
                    })
                  : infoRow({
                      title: "Loading Antigravity settings…",
                      description: "Loading Antigravity settings and available MCP servers.",
                      children: () => createComponent(ui.Loader, { size: "small" }),
                    }),
              );
            }

            const { effective, overrides, quotaBridgeToken: tokenInfo, quotaBridgePort: portInfo } = snapshot;
            const overrideCount = countSettingsOverrides(overrides);
            const controlsFor = (sec: AgySettingsControlSpec["section"]) =>
              AGY_SETTINGS_CONTROL_ROWS.filter((c) => c.section === sec).map((c) => controlRow(c, effective));
            const byId = (id: string) => {
              const spec = AGY_SETTINGS_CONTROL_ROWS.find((c) => c.rowId === id)!;
              return controlRow(spec, effective);
            };

            const portValidationMessage = () => {
              const t = currentPortDraft().trim();
              if (!t || portInfo.readOnly) return "";
              const r = validateQuotaBridgePortInput(t);
              return "message" in r ? r.message : "";
            };
            const tokenValidationMessage = () => {
              const t = guiState.tokenDraft.trim();
              if (!t || tokenInfo.readOnly) return "";
              const r = validateQuotaBridgeTokenInput(guiState.tokenDraft);
              return "message" in r ? r.message : "";
            };

            const sections: unknown[] = [];
            if (guiState.settingsError || guiState.settingsNeedsRefresh || snapshot.legacyOptionsNotice) {
              sections.push(
                section("Notice", () => {
                  const rows: unknown[] = [];
                  if (snapshot.legacyOptionsNotice) rows.push(infoRow({ title: "Old opencode.json(c) options", description: snapshot.legacyOptionsNotice }));
                  if (guiState.settingsError) rows.push(infoRow({ title: "Settings error", description: guiState.settingsError }));
                  if (guiState.settingsNeedsRefresh) {
                    const active = ctx.sessions.current();
                    rows.push(
                      infoRow({
                        title: "Active ACP sessions need refresh",
                        description: "Bridge, MCP, or authentication settings changed. New ACP sessions pick them up automatically; run /agy-refresh for active sessions.",
                        children: () => active ? createComponent(ui.Button, { variant: "contrast", size: "small", icon: "refresh", onClick: () => { void runRefresh(active); }, children: "Refresh active session" }) : undefined,
                      }),
                    );
                  }
                  return rows;
                }),
              );
            }

            sections.push(
              section("Desktop & TUI", () => controlsFor("desktop-tui")),
              section("Updates", () => [
                ...controlsFor("updates"),
                infoRow({
                  id: "agy-updates-check-now",
                  title: "Check for updates",
                  description: () => updateStatus === "checking" ? "Checking npm for updates…" : updateStatus === "updating" ? "Installing opencode-agy-client update…" : "Check npm for a newer opencode-agy-client release.",
                  children: () => createComponent(ui.Button, { variant: "neutral", size: "small", icon: "refresh", get disabled() { return guiState.updateStatus !== "idle"; }, onClick: () => { void runCheckForUpdates({ manual: true }); }, children: "Check now" }),
                }),
              ]),
              section("Bridges & Authentication", () => controlsFor("bridges")),
              section("Code Mode MCP Access", () => renderMcpRows("codeMode", snapshot)),
              section("ACP MCP Forwarding", () => [byId("mcpForward.enabled"), ...renderMcpRows("mcpForward", snapshot)]),
              section("Quota Bridge", () => {
                const quotaBridgeFieldRows = (opts: {
                  id: string;
                  title: string;
                  description: () => string;
                  readOnly: boolean;
                  readOnlyPlaceholder: string;
                  placeholder: string;
                  password?: boolean;
                  getDraft: () => string;
                  setDraft: (v: string) => void;
                  validationMessage: () => string;
                  canSave: () => boolean;
                  onSave: () => void;
                  onClear?: () => void;
                }) => [
                  infoRow({
                    id: opts.id,
                    title: opts.title,
                    description: opts.description,
                    children: () =>
                      opts.readOnly
                        ? createComponent(ui.TextInput, { label: opts.title, ...(opts.password ? { type: "password" } : {}), value: "", placeholder: opts.readOnlyPlaceholder, disabled: true, onInput: () => {} })
                        : [
                            createComponent(ui.TextInput, {
                              label: opts.title,
                              ...(opts.password ? { type: "password" } : {}),
                              get value() { return opts.getDraft(); },
                              placeholder: opts.placeholder,
                              get disabled() { return guiState.settingsSaving; },
                              get invalid() { return Boolean(opts.validationMessage()); },
                              onInput: opts.setDraft,
                              onSubmit: opts.onSave,
                            }),
                            createComponent(ui.Button, {
                              variant: "contrast",
                              size: "small",
                              get disabled() { return guiState.settingsSaving || !opts.canSave(); },
                              onClick: opts.onSave,
                              children: "Save",
                            }),
                            ...(opts.onClear
                              ? [createComponent(ui.Button, { variant: "neutral", size: "small", get disabled() { return guiState.settingsSaving; }, onClick: opts.onClear, children: "Clear" })]
                              : []),
                          ],
                  }),
                  renderQuotaBridgeValidation(opts.validationMessage),
                ];

                return [
                  byId("quotaBridge.enabled"),
                  ...quotaBridgeFieldRows({
                    id: "agy-quota-bridge-port",
                    title: "Quota bridge port",
                    description: () => formatQuotaBridgePortDescription(portInfo),
                    readOnly: portInfo.readOnly,
                    readOnlyPlaceholder: portInfo.port > 0 ? String(portInfo.port) : "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT)",
                    placeholder: portInfo.port > 0 ? `${portInfo.port} (saved)` : "0 = Auto (OS-assigned)",
                    getDraft: currentPortDraft,
                    setDraft: (v) => updateGuiState((d) => { d.portDraft = v; }),
                    validationMessage: portValidationMessage,
                    canSave: () => validateQuotaBridgePortInput(currentPortDraft()).ok,
                    onSave: () => { void saveQuotaBridgePort(); },
                  }),
                  ...quotaBridgeFieldRows({
                    id: "agy-quota-bridge-token",
                    title: "Quota bridge access token",
                    description: () => formatQuotaBridgeTokenDescription(tokenInfo),
                    readOnly: tokenInfo.readOnly,
                    readOnlyPlaceholder: tokenInfo.masked ?? "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)",
                    placeholder: "Enter new token (32+ chars)",
                    password: true,
                    getDraft: () => guiState.tokenDraft,
                    setDraft: (v) => updateGuiState((d) => { d.tokenDraft = v; }),
                    validationMessage: tokenValidationMessage,
                    canSave: () => validateQuotaBridgeTokenInput(guiState.tokenDraft).ok,
                    onSave: () => { void saveQuotaBridgeToken(); },
                    ...(overrides.quotaBridge?.hasTokenOverride === true
                      ? { onClear: () => { void commitSettings({ patch: { quotaBridge: { token: null } }, clearTokenDraft: true, successMessage: "Quota bridge token cleared." }); } }
                      : {}),
                  }),
                ];
              }),
              section("Reset", () =>
                infoRow({
                  id: "agy-settings-reset",
                  title: "Reset Antigravity settings",
                  description: () => overrideCount > 0 ? `Clear ${overrideCount} saved setting${overrideCount === 1 ? "" : "s"} and revert to built-in defaults.` : "No saved settings; currently using built-in defaults.",
                  children: () => createComponent(ui.Button, { variant: "danger", size: "small", icon: "reset", disabled: guiState.settingsSaving || overrideCount === 0, onClick: () => { void commitSettings({ reset: true }); }, children: "Reset all settings" }),
                }),
              ),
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
        isDisposed: () => ctx.signal.aborted,
      });
    }

    return () => {
      if (cancelAutoUpdateCheck !== undefined) {
        cancelAutoUpdateCheck();
        cancelAutoUpdateCheck = undefined;
      }
      updateGuiState((draft) => { draft.tokenDraft = ""; draft.portDraft = ""; });
      callStop(stopActiveSettingsSubscription);
      activeSettingsConnection = undefined;
      callStop(stopActiveSubscription);
    };
  },
});

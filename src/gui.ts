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
} from "@opencode/plugin/gui";
import { Schema } from "effect";
import { createComponent } from "solid-js";
import {
  AgyRpc,
  type AgyAuthMethodSetting,
  type AgyBlockState,
  type AgySettingsSnapshot,
  type AgyUpdateSettingsInput,
} from "./rpc.js";
import {
  AGY_SETTINGS_PAGE_ID,
  AGY_SETTINGS_SEARCH_ENTRIES,
  AUTH_METHOD_SELECT_OPTIONS,
  GUI_PROVIDER_ID,
  MCP_ACCESS_SELECT_OPTIONS,
  TUI_QUOTA_INDICATOR_SELECT_OPTIONS,
  applyMcpServerMode,
  buildComposerPillView,
  buildMcpServerRows,
  buildQuotaRequestKey,
  combineAbortSignals,
  formatQuotaBridgePortDescription,
  formatQuotaBridgeTokenDescription,
  isSameGuiServerConnection,
  parseQuotaRequestKey,
  parseQuotaResponse,
  parseStatusResponse,
  quotaIndicatorToSelectValue,
  resolveGuiRpcTarget,
  resolveGuiServerConnection,
  resolveGuiSessionDirectory,
  resolveGuiSettingsServerConnection,
  selectServerQuotaEntries,
  selectValueToQuotaIndicator,
  type GuiMcpServerRowModel,
  type GuiQuotaSnapshot,
  type GuiServerConnection,
  type McpServerAccessMode,
  type TuiQuotaIndicatorSelectValue,
} from "./gui-helpers.js";
import {
  countSettingsOverrides,
  createQuotaSequenceGuard,
  extractBlockStateFromRpcError,
  formatBlockTransitionNotice,
  formatQuotaDialogMessage,
  formatRpcError,
  formatSettingsError,
  formatUpdateAvailableMessage,
  isBlockActive,
  parseBlockState,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  runAgyUpdateFlow,
  SESSION_RESET_TOAST_MESSAGE,
  shouldRunAutoUpdateCheck,
  subscribeAgyRpcEvents,
  subscribeServerReconnect,
  validateQuotaBridgePortInput,
  validateQuotaBridgeTokenInput,
  type PluginUpdatePrefs,
  type PluginUpdateStatus,
} from "./tui-helpers.js";

const QUOTA_REFRESH_MS = 5 * 60 * 1000;
const RECONNECT_DEBOUNCE_MS = 2_000;
const AUTO_UPDATE_DELAY_MS = 1500;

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

interface GuiQuotaMemoryState {
  refreshTick: number;
  manualQuotas: Record<string, GuiQuotaSnapshot | undefined>;
  pushedQuotas: Record<string, GuiQuotaSnapshot | undefined>;
  blocks: Record<string, AgyBlockState | undefined>;
  alerts: Record<string, string | undefined>;
  updateAvailable: boolean;
  updateStatus: PluginUpdateStatus;
  effectiveGui: {
    quotaPill: boolean;
    commands: boolean;
  };
  settingsSnapshot?: AgySettingsSnapshot;
  settingsLoading: boolean;
  settingsSaving: boolean;
  settingsError?: string;
  settingsNeedsRefresh: boolean;
  tokenDraft: string;
  portDraft: string;
}

export default Plugin.define({
  icons: {
    antigravity: AGY_ICON_SVG,
  },
  stores: {
    updatePrefs: Store.global(UpdatePrefsSchema, {
      autoCheck: true,
      lastCheckedAt: 0,
    }),
  },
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
        effectiveGui: {
          quotaPill: true,
          commands: true,
        },
        settingsSnapshot: undefined,
        settingsLoading: false,
        settingsSaving: false,
        settingsError: undefined,
        settingsNeedsRefresh: false,
        tokenDraft: "",
        portDraft: "",
      },
    });

    const fallbackUpdatePrefs = { autoCheck: true, lastCheckedAt: 0 };
    const updatePrefsStore = ctx.stores?.updatePrefs;
    let autoCheckOverride: boolean | undefined;
    let updateStatus: PluginUpdateStatus = "idle";
    let autoUpdateTimer: ReturnType<typeof setTimeout> | undefined;

    function setUpdateStatus(next: PluginUpdateStatus): void {
      updateStatus = next;
      updateGuiState((draft) => {
        draft.updateStatus = next;
      });
    }

    function getUpdatePrefs(): PluginUpdatePrefs {
      const value = updatePrefsStore?.value;
      return {
        autoCheck:
          autoCheckOverride ??
          (typeof value?.autoCheck === "boolean" ? value.autoCheck : fallbackUpdatePrefs.autoCheck),
        lastCheckedAt:
          typeof value?.lastCheckedAt === "number" && Number.isFinite(value.lastCheckedAt)
            ? value.lastCheckedAt
            : fallbackUpdatePrefs.lastCheckedAt,
      };
    }

    function setUpdatePrefs(patch: Partial<PluginUpdatePrefs>): void {
      if (typeof patch.autoCheck === "boolean") {
        autoCheckOverride = patch.autoCheck;
        fallbackUpdatePrefs.autoCheck = patch.autoCheck;
      }
      if (typeof patch.lastCheckedAt === "number") fallbackUpdatePrefs.lastCheckedAt = patch.lastCheckedAt;
      if (patch.autoCheck === false && autoUpdateTimer !== undefined) {
        clearTimeout(autoUpdateTimer);
        autoUpdateTimer = undefined;
      }
      if (!updatePrefsStore) return;
      updatePrefsStore.update((draft) => {
        if (typeof patch.autoCheck === "boolean") draft.autoCheck = patch.autoCheck;
        if (typeof patch.lastCheckedAt === "number") draft.lastCheckedAt = patch.lastCheckedAt;
        return undefined;
      });
    }

    function isCommandsEnabled(): boolean {
      return guiState.effectiveGui?.commands ?? true;
    }

    function isQuotaPillEnabled(): boolean {
      return guiState.effectiveGui?.quotaPill ?? true;
    }

    function currentPortDraft(): string {
      const value = guiState.portDraft;
      return typeof value === "string" ? value : "";
    }

    const lastQuotaFetchByServer = new Map<string, number>();
    const lastClientByServer = new Map<string, unknown>();
    const quotaSeq = createQuotaSequenceGuard();
    let stopActiveSubscription: (() => void) | undefined;
    let stopActiveSettingsSubscription: (() => void) | undefined;
    let activeSettingsConnection: GuiServerConnection | undefined;

    /** Maps a reset session id to the server that owns it, so per-server quota state clears correctly. */
    function serverIdForSessionID(sessionID: string | undefined): string | undefined {
      if (!sessionID) return undefined;
      const match = ctx.sessions.list().find((entry) => entry.id === sessionID);
      const id = match?.server?.id;
      return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
    }

    /** Drops cached quota, block, and alert state for one server after its ACP session resets. */
    function clearServerQuotaState(serverId: string): void {
      lastQuotaFetchByServer.delete(serverId);
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        delete draft.manualQuotas[serverId];
        delete draft.pushedQuotas[serverId];
        // A ToS disable latch is identity-level, so a session reset must not clear it.
        if (draft.blocks[serverId]?.kind === "tos_disabled") return;
        delete draft.blocks[serverId];
        delete draft.alerts[serverId];
      });
    }

    function bumpRefreshTick(): void {
      updateGuiState((draft) => {
        draft.refreshTick += 1;
      });
    }

    function applyServerQuota(
      serverId: string,
      entries: readonly GuiQuotaSnapshot["entries"][number][],
      updatedAt: number,
      source: "manual" | "pushed",
    ): void {
      lastQuotaFetchByServer.set(serverId, updatedAt);
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        draft.blocks ??= {};
        draft.alerts ??= {};
        const snapshot: GuiQuotaSnapshot = {
          serverId,
          entries: entries.map((entry) => ({ ...entry })),
          updatedAt,
        };
        if (source === "manual") {
          draft.manualQuotas[serverId] = snapshot;
        } else {
          draft.pushedQuotas[serverId] = snapshot;
        }
        delete draft.blocks[serverId];
        delete draft.alerts[serverId];
      });
    }

    function applyServerBlock(serverId: string, block: AgyBlockState): void {
      quotaSeq.invalidate();
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (block.kind === "none") {
          delete draft.blocks[serverId];
          delete draft.alerts[serverId];
        } else {
          draft.blocks[serverId] = block;
          draft.alerts[serverId] = block.message;
        }
      });
    }

    function applyServerError(serverId: string, err: unknown): void {
      const block = extractBlockStateFromRpcError(err);
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (block.kind === "cooldown" || block.kind === "tos_disabled") {
          draft.blocks[serverId] = block;
          draft.alerts[serverId] = block.message;
        } else {
          delete draft.blocks[serverId];
          draft.alerts[serverId] = block.message;
        }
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
        draft.effectiveGui = {
          quotaPill: snapshot.effective.gui.quotaPill,
          commands: snapshot.effective.gui.commands,
        };
        if (options?.requiresRefresh) {
          draft.settingsNeedsRefresh = true;
        }
        if (options?.clearTokenDraft) {
          draft.tokenDraft = "";
        }
        if (options?.clearPortDraft) {
          draft.portDraft = "";
        }
      });
    }

    function stopSubscription(): void {
      const stop = stopActiveSubscription;
      stopActiveSubscription = undefined;
      if (!stop) return;
      try {
        stop();
      } catch {
        // Ignore teardown errors when switching servers or unloading.
      }
    }

    function stopSettingsSubscription(): void {
      const stop = stopActiveSettingsSubscription;
      stopActiveSettingsSubscription = undefined;
      activeSettingsConnection = undefined;
      if (!stop) return;
      try {
        stop();
      } catch {
        // Ignore teardown errors when switching servers or unloading.
      }
    }

    function resolveTarget(session?: MountedSession, signal?: AbortSignal) {
      return resolveGuiRpcTarget(session ?? ctx.sessions.current(), ctx.client, signal);
    }

    function resolveSettingsTarget(conn?: GuiServerConnection, signal?: AbortSignal) {
      const session = ctx.sessions.current();
      const resolvedConn =
        conn ?? activeSettingsConnection ?? resolveGuiSettingsServerConnection(session, ctx.servers, ctx.client);
      if (resolvedConn) {
        const directory = resolveGuiSessionDirectory(session);
        const options =
          directory || signal
            ? {
                ...(directory ? { location: { directory } } : {}),
                ...(signal ? { signal } : {}),
              }
            : undefined;
        return {
          client: resolvedConn.client,
          serverId: resolvedConn.serverId,
          ...(directory ? { directory } : {}),
          ...(options ? { options } : {}),
        };
      }
      return resolveTarget(session, signal);
    }

    function activeAgySession(): MountedSession | undefined {
      const session = ctx.sessions.current();
      const model = ctx.screen.current()?.composer.model();
      if (!session || model?.providerID !== GUI_PROVIDER_ID) return undefined;
      return session;
    }

    async function fetchSettings(
      conn?: GuiServerConnection,
      options?: { readonly silent?: boolean; readonly signal?: AbortSignal },
    ): Promise<AgySettingsSnapshot | undefined> {
      const combinedSignal = combineAbortSignals(ctx.signal, options?.signal);
      const target = resolveSettingsTarget(conn, combinedSignal);
      const rpc = target.client.rpc(AgyRpc) as {
        getSettings?: (input: Record<string, never>, callOptions?: unknown) => Promise<unknown>;
      };
      if (typeof rpc?.getSettings !== "function") return undefined;

      if (!options?.silent) {
        updateGuiState((draft) => {
          draft.settingsLoading = true;
          draft.settingsError = undefined;
        });
      }
      try {
        const raw = await rpc.getSettings({}, target.options);
        if (combinedSignal?.aborted || ctx.signal.aborted) return undefined;
        const parsed = parseSettingsSnapshot(raw);
        if (!parsed) {
          if (!options?.silent) {
            updateGuiState((draft) => {
              draft.settingsError = "Received an invalid settings response from the Antigravity server.";
            });
          }
          return undefined;
        }
        applySettingsSnapshot(parsed);
        return parsed;
      } catch (err) {
        if (combinedSignal?.aborted || ctx.signal.aborted) return undefined;
        if (!options?.silent) {
          const message = formatSettingsError(err);
          updateGuiState((draft) => {
            draft.settingsError = message;
          });
        }
        return undefined;
      } finally {
        if (!options?.silent && !ctx.signal.aborted) {
          updateGuiState((draft) => {
            draft.settingsLoading = false;
          });
        }
      }
    }

    async function mutateSettings(
      patch: AgyUpdateSettingsInput,
      options?: { readonly clearTokenDraft?: boolean; readonly clearPortDraft?: boolean; readonly successMessage?: string },
    ): Promise<boolean> {
      if (ctx.signal.aborted || guiState.settingsSaving) return false;
      const target = resolveSettingsTarget(undefined, ctx.signal);
      const rpc = target.client.rpc(AgyRpc) as {
        updateSettings?: (input: AgyUpdateSettingsInput, callOptions?: unknown) => Promise<unknown>;
      };
      if (typeof rpc?.updateSettings !== "function") {
        const message = "This server does not support Antigravity settings updates.";
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        ctx.toast.show({
          title: "Antigravity Settings",
          description: message,
          variant: "error",
        });
        return false;
      }

      updateGuiState((draft) => {
        draft.settingsSaving = true;
        draft.settingsError = undefined;
      });
      try {
        const raw = await rpc.updateSettings(patch, target.options);
        if (ctx.signal.aborted) return false;
        const parsed = parseSettingsChangedEvent(raw);
        if (!parsed) {
          throw new Error("Received an invalid settings response from the Antigravity server.");
        }
        applySettingsSnapshot(parsed, {
          requiresRefresh: parsed.requiresRefresh,
          clearTokenDraft: options?.clearTokenDraft,
          clearPortDraft: options?.clearPortDraft,
        });
        if (parsed.requiresRefresh) {
          ctx.toast.show({
            title: "Antigravity Settings",
            description: "Saved. Changes apply to new ACP sessions — run /agy-refresh in active sessions.",
            variant: "default",
          });
        } else if (options?.successMessage) {
          ctx.toast.show({
            title: "Antigravity Settings",
            description: options.successMessage,
            variant: "success",
          });
        }
        return true;
      } catch (err) {
        if (ctx.signal.aborted) return false;
        const message = formatSettingsError(err);
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        ctx.toast.show({
          title: "Antigravity Settings",
          description: message,
          variant: "error",
        });
        return false;
      } finally {
        if (!ctx.signal.aborted) {
          updateGuiState((draft) => {
            draft.settingsSaving = false;
          });
        }
      }
    }

    async function resetAllSettings(): Promise<boolean> {
      if (ctx.signal.aborted || guiState.settingsSaving) return false;
      const confirmed = await ctx.dialogs.confirm({
        title: "Reset Antigravity settings?",
        description: "This clears all saved settings and reverts to built-in defaults.",
        confirm: "Reset all settings",
        cancel: "Cancel",
      });
      if (ctx.signal.aborted || !confirmed) return false;

      const target = resolveSettingsTarget(undefined, ctx.signal);
      const rpc = target.client.rpc(AgyRpc) as {
        resetSettings?: (input: Record<string, never>, callOptions?: unknown) => Promise<unknown>;
      };
      if (typeof rpc?.resetSettings !== "function") {
        const message = "This server does not support resetting Antigravity settings.";
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        ctx.toast.show({
          title: "Antigravity Settings",
          description: message,
          variant: "error",
        });
        return false;
      }

      updateGuiState((draft) => {
        draft.settingsSaving = true;
        draft.settingsError = undefined;
      });
      try {
        const raw = await rpc.resetSettings({}, target.options);
        if (ctx.signal.aborted) return false;
        const parsed = parseSettingsChangedEvent(raw);
        if (!parsed) {
          throw new Error("Received an invalid settings response from the Antigravity server.");
        }
        applySettingsSnapshot(parsed, {
          requiresRefresh: parsed.requiresRefresh,
          clearTokenDraft: true,
          clearPortDraft: true,
        });
        ctx.toast.show({
          title: "Antigravity Settings Reset",
          description: parsed.requiresRefresh
            ? "Saved settings cleared. Run /agy-refresh in active sessions to apply bridge and MCP changes."
            : "All saved settings were reset.",
          variant: "success",
        });
        return true;
      } catch (err) {
        if (ctx.signal.aborted) return false;
        const message = formatSettingsError(err);
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        ctx.toast.show({
          title: "Antigravity Settings",
          description: message,
          variant: "error",
        });
        return false;
      } finally {
        if (!ctx.signal.aborted) {
          updateGuiState((draft) => {
            draft.settingsSaving = false;
          });
        }
      }
    }

    async function saveQuotaBridgeToken(): Promise<void> {
      const validation = validateQuotaBridgeTokenInput(guiState.tokenDraft);
      if ("message" in validation) {
        const message = validation.message;
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        return;
      }
      await mutateSettings(
        { quotaBridge: { token: validation.token } },
        { clearTokenDraft: true, successMessage: "Quota bridge token saved." },
      );
    }

    async function clearQuotaBridgeToken(): Promise<void> {
      await mutateSettings(
        { quotaBridge: { token: null } },
        { clearTokenDraft: true, successMessage: "Quota bridge token cleared." },
      );
    }

    async function saveQuotaBridgePort(): Promise<void> {
      const validation = validateQuotaBridgePortInput(currentPortDraft());
      if ("message" in validation) {
        const message = validation.message;
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        return;
      }
      await mutateSettings(
        { quotaBridge: { port: validation.port } },
        {
          clearPortDraft: true,
          successMessage: validation.port === null ? "Quota bridge port set to Auto." : "Quota bridge port saved.",
        },
      );
    }

    async function copyToClipboard(text: string, title: string): Promise<void> {
      if (typeof ctx.system?.copy !== "function") return;
      try {
        await ctx.system.copy(text);
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title,
          description: "Copied to clipboard.",
          variant: "success",
        });
      } catch (err) {
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error",
        });
      }
    }

    function openScrollableModal(options: {
      readonly title: string;
      readonly size: "large" | "x-large";
      readonly copyText: string;
      readonly renderBody: () => unknown;
    }): boolean {
      const ui = ctx.ui;
      if (typeof ctx.dialogs?.open !== "function" || !ui?.Dialog || !ui?.Button) {
        return false;
      }
      ctx.dialogs.open((dialog) =>
        createComponent(ui.Dialog, {
          title: options.title,
          size: options.size,
          get children() {
            return options.renderBody();
          },
          get footer() {
            const buttons = [];
            if (typeof ctx.system?.copy === "function") {
              buttons.push(
                createComponent(ui.Button, {
                  variant: "neutral",
                  icon: "copy",
                  onClick: () => {
                    void copyToClipboard(options.copyText, options.title);
                  },
                  children: "Copy",
                }),
              );
            }
            buttons.push(
              createComponent(ui.Button, {
                variant: "contrast",
                autofocus: true,
                onClick: () => dialog.close(),
                children: "Close",
              }),
            );
            return buttons;
          },
        }),
      );
      return true;
    }

    async function runStatus(verbose = false, targetSession?: MountedSession): Promise<void> {
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const raw = await target.client.rpc(AgyRpc).status(
          {
            ...(target.sessionID ? { sessionID: target.sessionID } : {}),
            ...(verbose ? { verbose: true } : {}),
          },
          target.options,
        );
        if (ctx.signal.aborted) return;
        const res = parseStatusResponse(raw);
        if (res.block) {
          applyServerBlock(target.serverId, res.block);
        }
        const markdown = res.markdown ?? res.summary;
        const opened =
          Boolean(ctx.ui?.Markdown) &&
          openScrollableModal({
            title,
            size: verbose ? "x-large" : "large",
            copyText: markdown,
            renderBody: () => createComponent(ctx.ui.Markdown, { text: markdown }),
          });
        if (!opened) {
          await ctx.dialogs.alert({
            title,
            description: markdown,
          });
        }
      } catch (err) {
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error",
        });
      }
    }

    async function runQuota(targetSession?: MountedSession): Promise<void> {
      const title = "Antigravity Quota";
      const target = resolveTarget(targetSession, ctx.signal);
      const seq = quotaSeq.next();
      try {
        const raw = await target.client.rpc(AgyRpc).quota({}, target.options);
        if (ctx.signal.aborted) return;
        const res = parseQuotaResponse(raw);
        const now = Date.now();
        if (quotaSeq.isLatest(seq)) {
          applyServerQuota(target.serverId, res.entries, now, "manual");
        }
        const formatted = formatQuotaDialogMessage(res.entries, res.text);
        const opened =
          Boolean(ctx.ui?.Code) &&
          openScrollableModal({
            title,
            size: "large",
            copyText: formatted,
            renderBody: () => createComponent(ctx.ui.Code, { content: formatted, language: "text" }),
          });
        if (!opened) {
          await ctx.dialogs.alert({
            title,
            description: formatted,
          });
        }
      } catch (err) {
        if (ctx.signal.aborted) return;
        if (quotaSeq.isLatest(seq)) {
          applyServerError(target.serverId, err);
        }
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error",
        });
      }
    }

    async function runRefresh(targetSession?: MountedSession): Promise<void> {
      const title = "Antigravity: Refresh ACP session";
      const target = resolveTarget(targetSession, ctx.signal);
      if (!target.sessionID) {
        ctx.toast.show({
          title,
          description: "Open a session first to refresh its Antigravity ACP session.",
          icon: "warning",
          variant: "default",
        });
        return;
      }
      try {
        await target.client.rpc(AgyRpc).reset({ sessionID: target.sessionID }, target.options);
        if (ctx.signal.aborted) return;
        updateGuiState((draft) => {
          draft.settingsNeedsRefresh = false;
        });
        ctx.toast.show({
          title: "Antigravity ACP session refreshed",
          description:
            "Your OpenCode chat history is preserved; the next message will start a fresh ACP session with recent chat context carried over (up to 64 KB).",
          variant: "success",
        });
      } catch (err) {
        if (ctx.signal.aborted) return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error",
        });
      }
    }

    async function runCheckForUpdates(options: {
      readonly manual: boolean;
      readonly session?: MountedSession;
    }): Promise<void> {
      const target = resolveTarget(options.session, ctx.signal);
      const locationInput = target.directory ? { location: { directory: target.directory } } : undefined;
      const reqOptions = ctx.signal ? { signal: ctx.signal } : undefined;

      await runAgyUpdateFlow(
        {
          isAborted: () => ctx.signal.aborted,
          getStatus: () => updateStatus,
          setStatus: (status) => setUpdateStatus(status),
          setUpdateAvailable: (available) => {
            updateGuiState((draft) => {
              draft.updateAvailable = available;
            });
          },
          listPlugins: () => target.client.plugin.list(locationInput, reqOptions),
          checkPlugin: (pluginTarget) =>
            target.client.plugin.check(
              {
                ...(locationInput ?? {}),
                target: pluginTarget,
              },
              reqOptions,
            ),
          updatePlugin: (pluginTarget) =>
            target.client.plugin.update(
              {
                ...(locationInput ?? {}),
                targets: [pluginTarget],
              },
              reqOptions,
            ),
          recordLastCheckedAt: (nowMs) => setUpdatePrefs({ lastCheckedAt: nowMs }),
          showInfo: (description) => {
            ctx.toast.show({
              title: "Antigravity Updates",
              description,
              variant: "default",
            });
          },
          showAutoUpdateAvailable: (version) => {
            ctx.toast.show({
              title: "Antigravity Update Available",
              description: formatUpdateAvailableMessage(version),
              variant: "default",
              duration: 10_000,
              actions: [
                {
                  label: "Install update",
                  run: () => {
                    void runCheckForUpdates({ manual: true, session: options.session });
                  },
                },
              ],
            });
          },
          confirmInstall: (version) =>
            ctx.dialogs.confirm({
              title: "Antigravity Update Available",
              description: `${formatUpdateAvailableMessage(version)} OpenCode will download the update and reload the plugin.`,
              confirm: "Install update",
              cancel: "Later",
            }),
          showUpdating: () => {
            const loadingToast = ctx.toast.show({
              title: "Updating opencode-agy-client",
              description: "Downloading and installing update...",
              variant: "loading",
              persistent: true,
            });
            return () => loadingToast.dismiss();
          },
          showUpdated: () => {
            ctx.toast.show({
              title: "Antigravity Updated",
              description: "opencode-agy-client updated. Reload or restart OpenCode Desktop if needed for GUI changes.",
              variant: "success",
            });
          },
          showError: (description) => {
            ctx.toast.show({
              title: "Antigravity Updates",
              description,
              variant: "error",
            });
          },
        },
        { manual: options.manual },
      );
    }

    function toggleAutoUpdateCheck(): void {
      const next = !getUpdatePrefs().autoCheck;
      setUpdatePrefs({ autoCheck: next });
      ctx.toast.show({
        title: "Antigravity Updates",
        description: next
          ? "Automatic update checks enabled (checks every 24h)."
          : "Automatic update checks disabled.",
        variant: "default",
      });
      const target = resolveSettingsTarget(undefined, ctx.signal);
      const rpc = target.client.rpc(AgyRpc) as {
        updateSettings?: (input: AgyUpdateSettingsInput, callOptions?: unknown) => Promise<unknown>;
      };
      if (typeof rpc?.updateSettings === "function") {
        void rpc
          .updateSettings({ updates: { autoCheck: next } }, target.options)
          .then((raw) => {
            if (ctx.signal.aborted) return;
            const parsed = parseSettingsChangedEvent(raw);
            if (parsed) applySettingsSnapshot(parsed);
          })
          .catch(() => {
            // Local preference already updated; ignore server sync errors here.
          });
      }
    }

    // Reconnect-aware settings_changed, state_changed (block toasts), and session_reset listeners.
    createKeyed(
      () => resolveGuiSettingsServerConnection(ctx.sessions.current(), ctx.servers, ctx.client),
      (conn: GuiServerConnection) => {
        stopSettingsSubscription();
        activeSettingsConnection = conn;
        const subController = new AbortController();
        const onPluginAbort = () => subController.abort();
        ctx.signal.addEventListener("abort", onPluginAbort, { once: true });

        const unsubscribeSettings = subscribeAgyRpcEvents(conn.data, {
          onSettingsChanged: (event) => {
            if (subController.signal.aborted) return;
            applySettingsSnapshot(event, {
              requiresRefresh: event.requiresRefresh,
            });
          },
          onStateChanged: (block) => {
            if (subController.signal.aborted) return;
            const now = Date.now();
            const previousBlock = guiState.blocks?.[conn.serverId];
            const wasBlocked = isBlockActive(previousBlock, now);
            const transition = formatBlockTransitionNotice(previousBlock, block, now);
            applyServerBlock(conn.serverId, block);
            if (transition) {
              ctx.toast.show({
                title: transition.title,
                description: transition.message,
                variant:
                  transition.transition === "blocked"
                    ? block.kind === "tos_disabled"
                      ? "error"
                      : "default"
                    : "success",
              });
            }
            if (wasBlocked && !isBlockActive(block, now) && isQuotaPillEnabled()) {
              bumpRefreshTick();
            }
          },
          onSessionReset: (payload) => {
            if (subController.signal.aborted) return;
            const resetServerId = serverIdForSessionID(payload.sessionID) ?? conn.serverId;
            clearServerQuotaState(resetServerId);
            if (resetServerId === conn.serverId) bumpRefreshTick();
            ctx.toast.show({
              title: "Antigravity",
              description: SESSION_RESET_TOAST_MESSAGE,
              variant: "default",
            });
          },
        });

        const unsubscribeReconnect = subscribeServerReconnect(conn.data, () => {
          if (subController.signal.aborted) return;
          void fetchSettings(conn, { silent: true, signal: subController.signal });
        });

        void fetchSettings(conn, { silent: true, signal: subController.signal });

        stopActiveSettingsSubscription = () => {
          ctx.signal.removeEventListener("abort", onPluginAbort);
          subController.abort();
          unsubscribeSettings();
          unsubscribeReconnect();
        };
      },
      {
        equals: isSameGuiServerConnection,
        otherwise: () => {
          stopSettingsSubscription();
        },
      },
    );

    // Command palette actions stay reactive to live `gui.commands` settings_changed updates.
    ctx.add(Command, {
      id: "status",
      title: "Antigravity: Show status",
      description: "Show Antigravity ACP bridge and session status",
      keywords: "antigravity agy acp status",
      group: "Antigravity",
      section: "session",
      get enabled() {
        return isCommandsEnabled();
      },
      run: () => runStatus(false),
    });

    ctx.add(Command, {
      id: "status.verbose",
      title: "Antigravity: Show verbose status",
      description: "Show detailed Antigravity ACP diagnostics and session state",
      keywords: "antigravity agy acp status verbose diagnostics",
      group: "Antigravity",
      section: "session",
      get enabled() {
        return isCommandsEnabled();
      },
      run: () => runStatus(true),
    });

    ctx.add(Command, {
      id: "quota",
      title: "Antigravity: Show quota",
      description: "Fetch and display remaining Antigravity model quota",
      keywords: "antigravity agy quota usage limits",
      group: "Antigravity",
      section: "model",
      get enabled() {
        return isCommandsEnabled();
      },
      run: () => runQuota(),
    });

    ctx.add(Command, {
      id: "refresh",
      title: "Antigravity: Refresh ACP session",
      description: "Drop the active Antigravity ACP process while preserving OpenCode chat history",
      keywords: "antigravity agy acp refresh reset restart",
      group: "Antigravity",
      section: "session",
      get enabled() {
        return isCommandsEnabled();
      },
      run: () => runRefresh(),
    });

    ctx.add(Command, {
      id: "update.check",
      title: "Antigravity: Check for updates",
      description: "Check for opencode-agy-client updates and install if available",
      keywords: "antigravity agy update upgrade version check",
      group: "Antigravity",
      section: "general",
      get enabled() {
        return isCommandsEnabled();
      },
      run: () => runCheckForUpdates({ manual: true }),
    });

    ctx.add(Command, () => ({
      id: "update.auto",
      title: getUpdatePrefs().autoCheck
        ? "Antigravity: Automatic update checks (On)"
        : "Antigravity: Automatic update checks (Off)",
      description: "Toggle automatic 24-hour update checks for opencode-agy-client",
      keywords: "antigravity agy update auto check toggle",
      group: "Antigravity",
      section: "general" as const,
      enabled: isCommandsEnabled(),
      run: () => toggleAutoUpdateCheck(),
    }));

    // Quota fetching and ComposerPill react immediately to live `gui.quotaPill` toggles.
    const quotaFetch = createLatest(
      () => {
        if (!isQuotaPillEnabled()) return undefined;
        const session = activeAgySession();
        const conn = resolveGuiServerConnection(session, ctx.servers, ctx.client);
        if (!session || !conn) return undefined;
        if (isBlockActive(guiState.blocks?.[conn.serverId], Date.now())) return undefined;
        const tick = typeof guiState.refreshTick === "number" ? guiState.refreshTick : 0;
        return buildQuotaRequestKey(
          GUI_PROVIDER_ID,
          conn.serverId,
          resolveGuiSessionDirectory(session),
          tick,
        );
      },
      async (key, signal) => {
        if (typeof key !== "string") return undefined;
        const parsed = parseQuotaRequestKey(key);
        const liveServer = ctx.servers.get(parsed.serverId);
        if (liveServer && liveServer.connected !== true) return undefined;
        const serverClient = liveServer?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
        const combinedSignal = combineAbortSignals(ctx.signal, signal);
        const options =
          parsed.directory || combinedSignal
            ? {
                ...(parsed.directory ? { location: { directory: parsed.directory } } : {}),
                ...(combinedSignal ? { signal: combinedSignal } : {}),
              }
            : undefined;
        const seq = quotaSeq.next();
        try {
          const raw = await serverClient.rpc(AgyRpc).quota({}, options);
          if (combinedSignal?.aborted || !quotaSeq.isLatest(seq)) return undefined;
          const res = parseQuotaResponse(raw);
          const now = Date.now();
          lastQuotaFetchByServer.set(parsed.serverId, now);
          updateGuiState((draft) => {
            draft.blocks ??= {};
            draft.alerts ??= {};
            delete draft.blocks[parsed.serverId];
            delete draft.alerts[parsed.serverId];
          });
          return {
            serverId: parsed.serverId,
            entries: res.entries.map((entry) => ({ ...entry })),
            updatedAt: now,
          } satisfies GuiQuotaSnapshot;
        } catch (err) {
          if (!combinedSignal?.aborted && quotaSeq.isLatest(seq)) {
            applyServerError(parsed.serverId, err);
          }
          throw err;
        }
      },
    );

    createKeyed(
      () => {
        if (!isQuotaPillEnabled()) return undefined;
        return resolveGuiServerConnection(activeAgySession(), ctx.servers, ctx.client);
      },
      (conn: GuiServerConnection) => {
        stopSubscription();
        const subController = new AbortController();
        const onPluginAbort = () => subController.abort();
        ctx.signal.addEventListener("abort", onPluginAbort, { once: true });

        const syncServerAfterReconnect = (skipDebounce = false) => {
          if (subController.signal.aborted) return;
          if (!skipDebounce) {
            const lastFetch = lastQuotaFetchByServer.get(conn.serverId) ?? 0;
            if (lastFetch > 0 && Date.now() - lastFetch < RECONNECT_DEBOUNCE_MS) return;
          }
          void (async () => {
            const statusRaw = await conn.client
              .rpc(AgyRpc)
              .status({}, { signal: subController.signal })
              .catch(() => undefined);
            if (subController.signal.aborted) return;
            const block = parseBlockState((statusRaw as Record<string, unknown> | undefined)?.block);
            if (block) {
              applyServerBlock(conn.serverId, block);
              if (isBlockActive(block, Date.now())) return;
            }
            bumpRefreshTick();
          })();
        };

        const previousClient = lastClientByServer.get(conn.serverId);
        lastClientByServer.set(conn.serverId, conn.client);
        if (previousClient !== undefined && previousClient !== conn.client) {
          // Controller replaced on restart while `connected` stayed true: sync block state and refetch.
          syncServerAfterReconnect(true);
        }

        const unsubscribeRpc = subscribeAgyRpcEvents(conn.data, {
          onQuotaUpdated: (payload) => {
            if (subController.signal.aborted) return;
            quotaSeq.next();
            applyServerQuota(conn.serverId, payload.entries, payload.updatedAt, "pushed");
          },
        });

        const unsubscribeReconnect = subscribeServerReconnect(conn.data, () => {
          syncServerAfterReconnect(false);
        });

        const timer = setInterval(() => {
          if (subController.signal.aborted) return;
          const live = ctx.servers.get(conn.serverId);
          if (live && live.connected !== true) return;
          if (isBlockActive(guiState.blocks?.[conn.serverId], Date.now())) return;
          bumpRefreshTick();
        }, QUOTA_REFRESH_MS);

        stopActiveSubscription = () => {
          clearInterval(timer);
          ctx.signal.removeEventListener("abort", onPluginAbort);
          subController.abort();
          unsubscribeRpc();
          unsubscribeReconnect();
        };
      },
      {
        equals: isSameGuiServerConnection,
        otherwise: () => {
          stopSubscription();
        },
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
        const manual = guiState.manualQuotas?.[serverId];
        const pushed = guiState.pushedQuotas?.[serverId];
        const entries = selectServerQuotaEntries(serverId, quotaFetch.latest, manual, pushed);
        const isActiveServer = activeAgySession()?.server.id === serverId;
        const now = Date.now();
        const block = guiState.blocks?.[serverId];
        const cooldownExpired = block?.kind === "cooldown" && !isBlockActive(block, now);
        const storedAlert = cooldownExpired ? undefined : guiState.alerts?.[serverId];
        const liveError = isActiveServer && quotaFetch.error !== undefined ? formatRpcError(quotaFetch.error) : undefined;
        const alert = storedAlert ?? liveError;
        return buildComposerPillView({
          providerID: model.providerID,
          modelID: model.modelID,
          entries,
          loading: isActiveServer && quotaFetch.loading,
          hasError: Boolean(alert) || (isActiveServer && quotaFetch.error !== undefined),
          idleIcon: agyIcon,
          ...(block ? { block } : {}),
          ...(alert ? { alert } : {}),
          updateAvailable: Boolean(guiState.updateAvailable),
          nowMs: now,
          actions: {
            showStatus: () => {
              void runStatus(false, session);
            },
            showVerboseStatus: () => {
              void runStatus(true, session);
            },
            showQuota: () => {
              void runQuota(session);
            },
            refreshSession: () => {
              void runRefresh(session);
            },
            checkForUpdates: () => {
              void runCheckForUpdates({ manual: true, session });
            },
          },
        });
      },
    });

    function renderMcpServerRow(
      row: GuiMcpServerRowModel,
      scope: "codeMode" | "mcpForward",
      onChangeMode: (serverName: string, mode: McpServerAccessMode) => void,
    ) {
      const ui = ctx.ui;
      const scopeLabel = scope === "codeMode" ? "Code Mode" : "ACP MCP forwarding";
      return createComponent(ui.SettingsRow, {
        title: row.name,
        description: row.description,
        get children() {
          if (!row.available) {
            return createComponent(ui.Button, {
              variant: "ghost",
              size: "small",
              icon: "trash",
              get disabled() {
                return guiState.settingsSaving;
              },
              onClick: () => onChangeMode(row.name, "default"),
              children: "Remove",
            });
          }
          return createComponent(ui.Select<McpServerAccessMode>, {
            label: `${row.name} (${scopeLabel})`,
            options: MCP_ACCESS_SELECT_OPTIONS,
            value: row.mode,
            get disabled() {
              return guiState.settingsSaving || (!row.eligible && row.mode === "default");
            },
            onChange: (nextMode) => onChangeMode(row.name, nextMode),
          });
        },
      });
    }

    // Native Desktop SettingsPage ("Antigravity"), always reachable.
    ctx.add(SettingsPage, {
      id: AGY_SETTINGS_PAGE_ID,
      title: "Antigravity",
      icon: agyIcon,
      entries: AGY_SETTINGS_SEARCH_ENTRIES,
      render() {
        const ui = ctx.ui;
        if (!ui?.SettingsLayout || !ui?.SettingsSection || !ui?.SettingsRow) {
          const notice = "Antigravity settings require a newer OpenCode Desktop version.";
          return ui?.Markdown ? createComponent(ui.Markdown, { text: notice }) : notice;
        }
        if (!guiState.settingsSnapshot && !guiState.settingsLoading) {
          void fetchSettings(undefined, { silent: false });
        }

        const portValidationMessage = (): string => {
          const draft = currentPortDraft();
          if (!draft.trim()) return "";
          const validation = validateQuotaBridgePortInput(draft);
          return "message" in validation ? validation.message : "";
        };

        const tokenValidationMessage = (): string => {
          const draft = guiState.tokenDraft;
          if (!draft.trim()) return "";
          const validation = validateQuotaBridgeTokenInput(draft);
          return "message" in validation ? validation.message : "";
        };

        // Inline validation text under a Quota Bridge input; the SDK ships no plain text primitive.
        const renderQuotaBridgeValidation = (message: () => string): unknown =>
          createComponent(
            (props: { message: () => string }) => {
              const text = props.message().trim();
              return text ? createComponent(ui.SettingsRow, { title: text }) : [];
            },
            { message },
          );

        return createComponent(ui.SettingsLayout, {
          title: "Antigravity",
          description:
            "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings. Saved settings take precedence over built-in defaults.",
          actions: [
            createComponent(ui.Button, {
              variant: "neutral",
              size: "small",
              icon: "refresh",
              get busy() {
                return guiState.settingsLoading;
              },
              get disabled() {
                return guiState.settingsSaving;
              },
              onClick: () => {
                void fetchSettings(undefined, { silent: false });
              },
              children: "Refresh",
            }),
            createComponent(ui.Button, {
              variant: "danger",
              size: "small",
              icon: "reset",
              get disabled() {
                return guiState.settingsSaving || countSettingsOverrides(guiState.settingsSnapshot?.overrides) === 0;
              },
              onClick: () => {
                void resetAllSettings();
              },
              children: "Reset all",
            }),
          ],
          get children() {
            const snapshot = guiState.settingsSnapshot;
            if (!snapshot) {
              if (guiState.settingsError) {
                return createComponent(ui.SettingsSection, {
                  title: "Status",
                  get children() {
                    return createComponent(ui.SettingsRow, {
                      title: "Unable to load Antigravity settings",
                      description: guiState.settingsError,
                      get children() {
                        return createComponent(ui.Button, {
                          variant: "neutral",
                          icon: "refresh",
                          onClick: () => {
                            void fetchSettings(undefined, { silent: false });
                          },
                          children: "Retry",
                        });
                      },
                    });
                  },
                });
              }
              return createComponent(ui.SettingsSection, {
                title: "Status",
                get children() {
                  return createComponent(ui.SettingsRow, {
                    title: "Loading Antigravity settings…",
                    description: "Loading Antigravity settings and available MCP servers.",
                    get children() {
                      return ui.Loader ? createComponent(ui.Loader, { size: "small" }) : undefined;
                    },
                  });
                },
              });
            }

            const effective = snapshot.effective;
            const overrides = snapshot.overrides;
            const tokenInfo = snapshot.quotaBridgeToken;
            const portInfo = snapshot.quotaBridgePort;
            const overrideCount = countSettingsOverrides(overrides);
            const codeModeRows = buildMcpServerRows(
              snapshot.availableMcpServers,
              effective.codeMode.mcpAllow,
              effective.codeMode.mcpDeny,
              "codeMode",
            );
            const mcpForwardRows = buildMcpServerRows(
              snapshot.availableMcpServers,
              effective.mcpForward.allow,
              effective.mcpForward.deny,
              "mcpForward",
            );
            const sections: unknown[] = [];

            if (guiState.settingsError || guiState.settingsNeedsRefresh || snapshot.legacyOptionsNotice) {
              sections.push(
                createComponent(ui.SettingsSection, {
                  title: "Notice",
                  get children() {
                    const noticeRows: unknown[] = [];
                    if (snapshot.legacyOptionsNotice) {
                      noticeRows.push(
                        createComponent(ui.SettingsRow, {
                          title: "Old opencode.json(c) options",
                          description: snapshot.legacyOptionsNotice,
                        }),
                      );
                    }
                    if (guiState.settingsError) {
                      noticeRows.push(
                        createComponent(ui.SettingsRow, {
                          title: "Settings error",
                          description: guiState.settingsError,
                        }),
                      );
                    }
                    if (guiState.settingsNeedsRefresh) {
                      const activeSession = ctx.sessions.current();
                      noticeRows.push(
                        createComponent(ui.SettingsRow, {
                          title: "Active ACP sessions need refresh",
                          description:
                            "Bridge, MCP, or authentication settings changed. New ACP sessions pick them up automatically; run /agy-refresh for active sessions.",
                          get children() {
                            return activeSession
                              ? createComponent(ui.Button, {
                                  variant: "contrast",
                                  size: "small",
                                  icon: "refresh",
                                  onClick: () => {
                                    void runRefresh(activeSession);
                                  },
                                  children: "Refresh active session",
                                })
                              : undefined;
                          },
                        }),
                      );
                    }
                    return noticeRows;
                  },
                }),
              );
            }

            // Section 1: Desktop & TUI
            sections.push(
              createComponent(ui.SettingsSection, {
                title: "Desktop & TUI",
                footer: "UI changes apply immediately without restarting active sessions.",
                get children() {
                  return [
                    createComponent(ui.SettingsRow, {
                      id: "agy-gui-quota-pill",
                      title: "Desktop quota pill",
                      description: "Show the Antigravity quota and status pill above the composer in OpenCode Desktop.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "Desktop quota pill",
                          hideLabel: true,
                          checked: effective.gui.quotaPill,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ gui: { quotaPill: checked } });
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-gui-commands",
                      title: "Desktop command palette actions",
                      description:
                        "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "Desktop command palette actions",
                          hideLabel: true,
                          checked: effective.gui.commands,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ gui: { commands: checked } });
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-tui-quota-indicator",
                      title: "TUI quota badge",
                      description:
                        "Show the Antigravity quota badge in the TUI prompt footer (Auto hides when opencode-quota is active).",
                      get children() {
                        return createComponent(ui.Select<TuiQuotaIndicatorSelectValue>, {
                          label: "TUI quota badge",
                          options: TUI_QUOTA_INDICATOR_SELECT_OPTIONS,
                          value: quotaIndicatorToSelectValue(effective.tui.quotaIndicator),
                          disabled: guiState.settingsSaving,
                          onChange: (nextValue) => {
                            void mutateSettings({
                              tui: { quotaIndicator: selectValueToQuotaIndicator(nextValue) },
                            });
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-tui-sidebar",
                      title: "TUI sidebar quota panel",
                      description: "Show Antigravity quota groups and alerts in the TUI sidebar.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "TUI sidebar quota panel",
                          hideLabel: true,
                          checked: effective.tui.sidebar,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ tui: { sidebar: checked } });
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-tui-commands",
                      title: "TUI command palette actions",
                      description: "Register Antigravity commands in the TUI command palette.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "TUI command palette actions",
                          hideLabel: true,
                          checked: effective.tui.commands,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ tui: { commands: checked } });
                          },
                        });
                      },
                    }),
                  ];
                },
              }),
            );

            // Section 2: Updates
            sections.push(
              createComponent(ui.SettingsSection, {
                title: "Updates",
                get children() {
                  return [
                    createComponent(ui.SettingsRow, {
                      id: "agy-updates-auto-check",
                      title: "Automatic update checks",
                      description: "Check for opencode-agy-client npm package updates every 24 hours.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "Automatic update checks",
                          hideLabel: true,
                          checked: effective.updates.autoCheck,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ updates: { autoCheck: checked } });
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-updates-check-now",
                      title: "Check for updates",
                      description: guiState.updateAvailable
                        ? "An opencode-agy-client update is available to install."
                        : "Check npm for a newer opencode-agy-client release and install if available.",
                      get children() {
                        return createComponent(ui.Button, {
                          variant: guiState.updateAvailable ? "contrast" : "neutral",
                          size: "small",
                          icon: "download",
                          busy: guiState.updateStatus !== "idle",
                          onClick: () => {
                            void runCheckForUpdates({ manual: true });
                          },
                          children: guiState.updateAvailable ? "Install update" : "Check for updates",
                        });
                      },
                    }),
                  ];
                },
              }),
            );

            // Section 3: Bridges & Authentication
            sections.push(
              createComponent(ui.SettingsSection, {
                title: "Bridges & Authentication",
                footer: "Bridge and authentication changes apply to new ACP sessions. Run /agy-refresh for active sessions.",
                get children() {
                  return [
                    createComponent(ui.SettingsRow, {
                      id: "agy-bridge-code-mode",
                      title: "Code Mode bridge",
                      description: "Expose the read-only Code Mode MCP server (code) to Antigravity sessions.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "Code Mode bridge",
                          hideLabel: true,
                          checked: effective.codeMode.enabled,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ codeMode: { enabled: checked } });
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-bridge-skills",
                      title: "Skills bridge",
                      description: "Expose the read-only opencode-skill MCP server for OpenCode skills.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "Skills bridge",
                          hideLabel: true,
                          checked: effective.skills,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ skills: checked });
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-bridge-worktrees",
                      title: "Worktrees bridge",
                      description: "Expose the opencode-worktree MCP server for git worktree management.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "Worktrees bridge",
                          hideLabel: true,
                          checked: effective.worktrees,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ worktrees: checked });
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-bridge-auth-method",
                      title: "Fallback authentication method",
                      description:
                        "Authentication method passed to agy acp when no explicit account login is configured.",
                      get children() {
                        return createComponent(ui.Select<AgyAuthMethodSetting>, {
                          label: "Fallback authentication method",
                          options: AUTH_METHOD_SELECT_OPTIONS,
                          value: effective.authMethod,
                          disabled: guiState.settingsSaving,
                          onChange: (nextAuth) => {
                            void mutateSettings({ authMethod: nextAuth });
                          },
                        });
                      },
                    }),
                  ];
                },
              }),
            );

            // Section 4: Code Mode MCP Access
            sections.push(
              createComponent(ui.SettingsSection, {
                title: "Code Mode MCP Access",
                footer:
                  "Allowlisted read-only OpenCode MCP servers are proxied inside Code Mode. Changes apply to new ACP sessions (run /agy-refresh for active sessions).",
                get children() {
                  if (codeModeRows.length === 0) {
                    return createComponent(ui.SettingsRow, {
                      id: "agy-codemode-mcp",
                      title: "No OpenCode MCP servers detected",
                      description: "Add MCP servers in opencode.jsonc to allowlist or denylist them for Code Mode.",
                    });
                  }
                  return [
                    createComponent(ui.SettingsRow, {
                      id: "agy-codemode-mcp",
                      title: "Code Mode MCP allowlist & denylist",
                      description: "Select Allow, Deny, or Default for each OpenCode MCP server.",
                    }),
                    ...codeModeRows.map((row) =>
                      renderMcpServerRow(row, "codeMode", (serverName, mode) => {
                        const updated = applyMcpServerMode(
                          effective.codeMode.mcpAllow,
                          effective.codeMode.mcpDeny,
                          serverName,
                          mode,
                        );
                        void mutateSettings({
                          codeMode: {
                            mcpAllow: updated.allow,
                            mcpDeny: updated.deny,
                          },
                        });
                      }),
                    ),
                  ];
                },
              }),
            );

            // Section 5: ACP MCP Forwarding
            sections.push(
              createComponent(ui.SettingsSection, {
                title: "ACP MCP Forwarding",
                footer:
                  "Forwarded MCP servers are passed directly to agy acp sessions. Changes apply to new ACP sessions (run /agy-refresh for active sessions).",
                get children() {
                  const rows: unknown[] = [
                    createComponent(ui.SettingsRow, {
                      id: "agy-mcp-forward-enabled",
                      title: "Enable MCP forwarding",
                      description: "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "Enable MCP forwarding",
                          hideLabel: true,
                          checked: effective.mcpForward.enabled,
                          disabled: guiState.settingsSaving,
                          onChange: (checked) => {
                            void mutateSettings({ mcpForward: { enabled: checked } });
                          },
                        });
                      },
                    }),
                  ];
                  if (mcpForwardRows.length === 0) {
                    rows.push(
                      createComponent(ui.SettingsRow, {
                        title: "No OpenCode MCP servers detected",
                        description: "Add MCP servers in opencode.jsonc to configure forwarding allow/deny lists.",
                      }),
                    );
                  } else {
                    for (const row of mcpForwardRows) {
                      rows.push(
                        renderMcpServerRow(row, "mcpForward", (serverName, mode) => {
                          const updated = applyMcpServerMode(
                            effective.mcpForward.allow,
                            effective.mcpForward.deny,
                            serverName,
                            mode,
                          );
                          void mutateSettings({
                            mcpForward: {
                              allow: updated.allow,
                              deny: updated.deny,
                            },
                          });
                        }),
                      );
                    }
                  }
                  return rows;
                },
              }),
            );

            // Section 6: Quota Bridge
            sections.push(
              createComponent(ui.SettingsSection, {
                title: "Quota Bridge",
                footer: "Quota bridge changes apply immediately without restarting active sessions.",
                get children() {
                  const canClearToken =
                    !tokenInfo.readOnly &&
                    (overrides.quotaBridge?.hasTokenOverride === true || tokenInfo.source === "storage");
                  return [
                    createComponent(ui.SettingsRow, {
                      id: "agy-quota-bridge-enabled",
                      title: "Enable local quota bridge",
                      description:
                        "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota.",
                      get children() {
                        return createComponent(ui.Switch, {
                          label: "Enable local quota bridge",
                          hideLabel: true,
                          checked: effective.quotaBridge.enabled,
                          get disabled() {
                            return guiState.settingsSaving;
                          },
                          onChange: (checked) => {
                            void mutateSettings(
                              { quotaBridge: { enabled: checked } },
                              {
                                successMessage: checked
                                  ? "Local quota bridge enabled."
                                  : "Local quota bridge disabled.",
                              },
                            );
                          },
                        });
                      },
                    }),
                    createComponent(ui.SettingsRow, {
                      id: "agy-quota-bridge-port",
                      title: "Quota bridge port",
                      description: formatQuotaBridgePortDescription(portInfo),
                      get children() {
                        if (portInfo.readOnly) {
                          return createComponent(ui.TextInput, {
                            label: "Quota bridge port",
                            value: "",
                            placeholder:
                              portInfo.port > 0
                                ? String(portInfo.port)
                                : "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT)",
                            disabled: true,
                            onInput: () => {},
                          });
                        }
                        return [
                          createComponent(ui.TextInput, {
                            label: "Quota bridge port",
                            get value() {
                              return currentPortDraft();
                            },
                            placeholder: portInfo.port > 0 ? `${portInfo.port} (saved)` : "0 = Auto (OS-assigned)",
                            get disabled() {
                              return guiState.settingsSaving;
                            },
                            get invalid() {
                              const trimmed = currentPortDraft().trim();
                              return trimmed.length > 0 && !validateQuotaBridgePortInput(trimmed).ok;
                            },
                            onInput: (nextValue) => {
                              updateGuiState((draft) => {
                                draft.portDraft = nextValue;
                              });
                            },
                            onSubmit: () => {
                              void saveQuotaBridgePort();
                            },
                          }),
                          createComponent(ui.Button, {
                            variant: "contrast",
                            size: "small",
                            get disabled() {
                              return guiState.settingsSaving || !validateQuotaBridgePortInput(currentPortDraft()).ok;
                            },
                            onClick: () => {
                              void saveQuotaBridgePort();
                            },
                            children: "Save",
                          }),
                        ];
                      },
                    }),
                    renderQuotaBridgeValidation(portValidationMessage),
                    createComponent(ui.SettingsRow, {
                      id: "agy-quota-bridge-token",
                      title: "Quota bridge access token",
                      description: formatQuotaBridgeTokenDescription(tokenInfo),
                      get children() {
                        if (tokenInfo.readOnly) {
                          return createComponent(ui.TextInput, {
                            label: "Quota bridge access token",
                            type: "password",
                            value: "",
                            placeholder: tokenInfo.masked ?? "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)",
                            disabled: true,
                            onInput: () => {},
                          });
                        }
                        const controls: unknown[] = [
                          createComponent(ui.TextInput, {
                            label: "Quota bridge access token",
                            type: "password",
                            get value() {
                              return guiState.tokenDraft;
                            },
                            placeholder: "Enter new token (32+ chars)",
                            get disabled() {
                              return guiState.settingsSaving;
                            },
                            get invalid() {
                              const trimmed = guiState.tokenDraft.trim();
                              return trimmed.length > 0 && !validateQuotaBridgeTokenInput(trimmed).ok;
                            },
                            onInput: (nextValue) => {
                              updateGuiState((draft) => {
                                draft.tokenDraft = nextValue;
                              });
                            },
                            onSubmit: () => {
                              void saveQuotaBridgeToken();
                            },
                          }),
                          createComponent(ui.Button, {
                            variant: "contrast",
                            size: "small",
                            get disabled() {
                              return guiState.settingsSaving || !validateQuotaBridgeTokenInput(guiState.tokenDraft).ok;
                            },
                            onClick: () => {
                              void saveQuotaBridgeToken();
                            },
                            children: "Save",
                          }),
                        ];
                        if (canClearToken) {
                          controls.push(
                            createComponent(ui.Button, {
                              variant: "neutral",
                              size: "small",
                              get disabled() {
                                return guiState.settingsSaving;
                              },
                              onClick: () => {
                                void clearQuotaBridgeToken();
                              },
                              children: "Clear",
                            }),
                          );
                        }
                        return controls;
                      },
                    }),
                    renderQuotaBridgeValidation(tokenValidationMessage),
                  ];
                },
              }),
            );

            // Section 7: Reset
            sections.push(
              createComponent(ui.SettingsSection, {
                title: "Reset",
                get children() {
                  return createComponent(ui.SettingsRow, {
                    id: "agy-settings-reset",
                    title: "Reset Antigravity settings",
                    description:
                      overrideCount > 0
                        ? `Clear ${overrideCount} saved setting${overrideCount === 1 ? "" : "s"} and revert to built-in defaults.`
                        : "No saved settings; currently using built-in defaults.",
                    get children() {
                      return createComponent(ui.Button, {
                        variant: "danger",
                        size: "small",
                        icon: "reset",
                        disabled: guiState.settingsSaving || overrideCount === 0,
                        onClick: () => {
                          void resetAllSettings();
                        },
                        children: "Reset all settings",
                      });
                    },
                  });
                },
              }),
            );

            return sections;
          },
        });
      },
    });

    if (shouldRunAutoUpdateCheck(getUpdatePrefs(), Date.now())) {
      autoUpdateTimer = setTimeout(() => {
        if (!ctx.signal.aborted && shouldRunAutoUpdateCheck(getUpdatePrefs(), Date.now())) {
          void runCheckForUpdates({ manual: false });
        }
      }, AUTO_UPDATE_DELAY_MS);
    }

    return () => {
      if (autoUpdateTimer !== undefined) {
        clearTimeout(autoUpdateTimer);
        autoUpdateTimer = undefined;
      }
      updateGuiState((draft) => {
        draft.tokenDraft = "";
        draft.portDraft = "";
      });
      stopSettingsSubscription();
      stopSubscription();
    };
  },
});

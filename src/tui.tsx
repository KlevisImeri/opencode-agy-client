/** @jsxImportSource @opentui/solid */
import { createElement, effect, setProp } from "@opentui/solid";
import { Plugin } from "@opencode/plugin/tui";
import { For, Show, createEffect, createRoot, createSignal } from "solid-js";
import { AgyRpc, type AgyBlockState, type AgySettingsSnapshot, type AgyUpdateSettingsInput } from "./rpc.js";
import {
  AGY_COMMAND_DESCRIPTORS,
  AGY_CONTROL_BY_ROW_ID,
  AUTO_UPDATE_COMMAND_TITLES,
  QUOTA_REFRESH_INTERVAL_MS,
  SESSION_RESET_TOAST_MESSAGE,
  applySettingsToTuiOptions,
  areUtilityCommandsEnabled,
  buildMcpServerPickerItems,
  buildSettingsMenuRows,
  createQuotaSequenceGuard,
  extractBlockStateFromRpcError,
  formatDialogCloseTitle,
  formatQuotaBadge,
  formatQuotaDialogMessage,
  formatQuotaSidebar,
  formatRpcError,
  formatSettingsError,
  formatUpdateAvailableMessage,
  hasAnySettingsOverride,
  hasOpencodeQuotaPlugin,
  isBlockActive,
  isSettingsCommandReachable,
  nextBlockAlertState,
  parseQuotaResponse,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  parseStatusResponse,
  resolveTuiOptions,
  runAgyUpdateFlow,
  scheduleAutoUpdateCheck,
  shouldRunAutoUpdateCheck,
  shouldShowQuotaIndicator,
  subscribeAgyRpcEvents,
  subscribeServerReconnect,
  toggleMcpServerInList,
  validateQuotaBridgePortInput,
  validateQuotaBridgeTokenInput,
  type AgyMcpListKind,
  type AgyTuiOptions,
  type BlockAlertTransition,
  type PluginUpdateStatus,
  type QuotaBadgeLevel,
  type QuotaBadgeView,
  type QuotaEntryLike,
  type QuotaSidebarAlert,
  type QuotaSidebarRow,
  type QuotaSidebarView,
  type SettingsRowId,
} from "./tui-helpers.js";

const PROVIDER_ID = "agy-client";

const MCP_LIST_META: Record<AgyMcpListKind, { title: string; mode: "codeMode" | "mcpForward"; section: "codeMode" | "mcpForward"; key: "mcpAllow" | "mcpDeny" | "allow" | "deny" }> = {
  codeModeAllow: { title: "Code Mode: Allowed MCP servers", mode: "codeMode", section: "codeMode", key: "mcpAllow" },
  codeModeDeny: { title: "Code Mode: Denied MCP servers", mode: "codeMode", section: "codeMode", key: "mcpDeny" },
  mcpForwardAllow: { title: "MCP Forward: Allowed servers", mode: "mcpForward", section: "mcpForward", key: "allow" },
  mcpForwardDeny: { title: "MCP Forward: Denied servers", mode: "mcpForward", section: "mcpForward", key: "deny" },
};

const SUBMENU_KINDS: Partial<Record<SettingsRowId, AgyMcpListKind>> = {
  "codeMode.mcpAllow": "codeModeAllow",
  "codeMode.mcpDeny": "codeModeDeny",
  "mcpForward.allow": "mcpForwardAllow",
  "mcpForward.deny": "mcpForwardDeny",
};

const MARKDOWN_SYNTAX_STYLES: Record<string, Record<string, boolean>> = {
  ...Object.fromEntries(["", ".1", ".2", ".3", ".4", ".5", ".6"].map((s) => [`markup.heading${s}`, { bold: true }])),
  "markup.strong": { bold: true },
  "markup.bold": { bold: true },
  "markup.italic": { italic: true },
  "markup.strikethrough": { strikethrough: true },
  "markup.quote": { dim: true },
  "markup.raw": { dim: true },
  "markup.raw.inline": { dim: true },
  "markup.link": { underline: true },
  "markup.link.label": { underline: true },
  "markup.link.url": { underline: true, dim: true },
  "markup.list": { dim: true },
  "punctuation.special": { dim: true },
  "punctuation.delimiter": { dim: true },
};

// Host supplies `@opentui/core` only at TUI runtime; dynamic import keeps plugin bundling clean.
async function loadMarkdownSyntaxStyle(scene: unknown): Promise<unknown> {
  if (!scene) return undefined;
  try {
    const mod: any = await import("@opentui/core");
    return typeof mod?.SyntaxStyle?.fromStyles === "function" ? mod.SyntaxStyle.fromStyles(MARKDOWN_SYNTAX_STYLES, scene) : undefined;
  } catch {
    return undefined;
  }
}

export default Plugin.define({
  id: "opencode-agy-client.tui",
  async setup(context) {
    const rpc = context.client.rpc(AgyRpc);
    const serverStatus: any = await rpc.status({}).catch(() => undefined);
    const initialOpts = resolveTuiOptions({ tui: serverStatus?.tui });
    const initialBlock = parseStatusResponse(serverStatus).block;
    const markdownSyntaxStyle = await loadMarkdownSyntaxStyle(context.renderer?.nativeScene);

    const [tuiOpts, setTuiOpts] = createSignal<AgyTuiOptions>(initialOpts);
    const [quotaPluginActive, setQuotaPluginActive] = createSignal(false);
    const [settingsSnapshot, setSettingsSnapshot] = createSignal<AgySettingsSnapshot | undefined>(undefined);
    const [requiresRefresh, setRequiresRefresh] = createSignal(false);

    let checkedQuotaPlugin = false;
    let refreshingCount = 0;
    let lastRefreshedAt = 0;
    let updateStatus: PluginUpdateStatus = "idle";
    let disposed = false;
    const quotaSeq = createQuotaSequenceGuard();

    const [updatePrefs, setUpdatePrefs] = context.storage.store("agy-update-prefs", { initial: { lastCheckedAt: 0 } });
    const [quotaState, updateQuotaState] = context.storage.memory("agy-quota-indicator", {
      initial: { entries: [] as QuotaEntryLike[], alert: undefined as string | undefined, block: undefined as AgyBlockState | undefined },
    });

    if (initialBlock && isBlockActive(initialBlock)) {
      updateQuotaState((draft) => {
        draft.block = initialBlock;
        draft.alert = initialBlock.message;
      });
    }

    const autoUpdateCheckEnabled = () => settingsSnapshot()?.effective.updates.autoCheck ?? true;
    const isQuotaIndicatorVisible = () => shouldShowQuotaIndicator(tuiOpts().quotaIndicator, quotaPluginActive());
    const isQuotaSurfaceActive = () => isQuotaIndicatorVisible() || tuiOpts().sidebar;
    const isQuotaPollingPaused = () => isBlockActive(quotaState.block, Date.now());
    const quotaPollingActive = () => isQuotaSurfaceActive() && context.ui.model.current()?.providerID === PROVIDER_ID && !isQuotaPollingPaused();

    async function ensureQuotaPluginChecked(): Promise<void> {
      if (checkedQuotaPlugin || disposed) return;
      checkedQuotaPlugin = true;
      const location = context.location ?? context.data.location.default();
      const listed = await context.client.plugin.list({ location }).catch(() => undefined);
      if (!disposed) setQuotaPluginActive(hasOpencodeQuotaPlugin(listed));
    }

    function applySettingsSnapshot(snapshot: AgySettingsSnapshot, opts?: { readonly requiresRefresh?: boolean }): void {
      setSettingsSnapshot(snapshot);
      const nextTui = applySettingsToTuiOptions(tuiOpts(), snapshot.effective.tui);
      setTuiOpts(nextTui);
      if (nextTui.quotaIndicator !== false) void ensureQuotaPluginChecked();
      if (opts?.requiresRefresh) setRequiresRefresh(true);
    }

    const [initialSettingsRaw] = await Promise.all([
      rpc.getSettings({}).catch(() => undefined),
      initialOpts.quotaIndicator !== false ? ensureQuotaPluginChecked() : Promise.resolve(),
    ]);
    const initialSettings = parseSettingsSnapshot(initialSettingsRaw);
    if (initialSettings) applySettingsSnapshot(initialSettings);

    function applyBlockAlert(transition: BlockAlertTransition): void {
      updateQuotaState((draft) => {
        draft.block = transition.block.kind === "none" ? undefined : transition.block;
        draft.alert = transition.alert === "" ? undefined : transition.alert;
      });
    }

    function applyQuota(entries: readonly QuotaEntryLike[]): void {
      const cleared = nextBlockAlertState({ block: quotaState.block, alert: quotaState.alert }, { kind: "quota_updated" });
      updateQuotaState((draft) => {
        draft.entries = Array.isArray(entries) ? entries.map((e) => ({ ...e })) : [];
        draft.block = cleared.block.kind === "none" ? undefined : cleared.block;
        draft.alert = cleared.alert === "" ? undefined : cleared.alert;
      });
    }

    function applyBlockState(block: AgyBlockState): void {
      quotaSeq.invalidate();
      applyBlockAlert(nextBlockAlertState({ block: quotaState.block, alert: quotaState.alert }, { kind: "state_changed", block }));
    }

    function applyQuotaError(err: unknown): void {
      const block = extractBlockStateFromRpcError(err);
      updateQuotaState((draft) => {
        draft.block = block.kind === "cooldown" || block.kind === "tos_disabled" ? block : undefined;
        draft.alert = block.message;
      });
    }

    const currentSessionID = () => {
      const route = context.ui.router.current();
      return route?.type === "session" ? route.sessionID : undefined;
    };

    const currentLocation = (sessionID?: string) => {
      const resolved = sessionID ?? currentSessionID();
      return (resolved ? context.data.session.get(resolved)?.location : undefined) ?? context.location ?? context.data.location.default();
    };

    const currentRpcOptions = (sessionID?: string) => {
      const dir = currentLocation(sessionID)?.directory;
      return dir ? { location: { directory: dir } } : undefined;
    };

    async function refreshQuota(options?: { readonly force?: boolean }): Promise<void> {
      if (!options?.force && (refreshingCount > 0 || isQuotaPollingPaused())) return;
      const seq = quotaSeq.next();
      refreshingCount += 1;
      try {
        const res = parseQuotaResponse(await rpc.quota({}, currentRpcOptions(currentSessionID())));
        if (!quotaSeq.isLatest(seq)) return;
        lastRefreshedAt = Date.now();
        applyQuota(res.entries);
      } catch (err) {
        if (!quotaSeq.isLatest(seq)) return;
        lastRefreshedAt = Date.now();
        applyQuotaError(err);
      } finally {
        refreshingCount = Math.max(0, refreshingCount - 1);
      }
    }

    async function syncAfterReconnect(): Promise<void> {
      lastRefreshedAt = 0;
      const rpcOpts = currentRpcOptions(currentSessionID());
      const [status, latestRaw] = await Promise.all([rpc.status({}, rpcOpts).catch(() => undefined), rpc.getSettings({}, rpcOpts).catch(() => undefined)]);
      const latestSettings = parseSettingsSnapshot(latestRaw);
      if (latestSettings) applySettingsSnapshot(latestSettings);
      if (status === undefined) {
        if (isBlockActive(quotaState.block, Date.now())) return;
      } else {
        const block = parseStatusResponse(status).block;
        if (block) {
          applyBlockState(block);
          if (isBlockActive(block, Date.now())) return;
        }
      }
      if (isQuotaSurfaceActive() && context.ui.model.current()?.providerID === PROVIDER_ID) void refreshQuota({ force: true });
    }

    const baseText = () => context.theme.text.base;
    const mutedColor = () => context.theme.text.muted;
    const quotaColor = (level: QuotaBadgeLevel) => {
      const f = context.theme.text.feedback;
      return level === "low" ? f.error.base : level === "warn" ? f.warning.base : f.info.base;
    };
    const toast = (title: string | undefined, message: string, variant: "info" | "success" | "warning" | "error", duration?: number) =>
      context.ui.toast.show({ ...(title !== undefined ? { title } : {}), message, variant, ...(duration !== undefined ? { duration } : {}) });

    function currentBadge(): QuotaBadgeView | undefined {
      if (!isQuotaIndicatorVisible()) return undefined;
      const model = context.ui.model.current();
      if (model?.providerID !== PROVIDER_ID) return undefined;
      return formatQuotaBadge(quotaState.entries, model.modelID, Date.now(), { block: quotaState.block, alert: quotaState.alert });
    }

    function currentSidebar(): QuotaSidebarView | undefined {
      if (!tuiOpts().sidebar || context.ui.model.current()?.providerID !== PROVIDER_ID) return undefined;
      return formatQuotaSidebar(quotaState.entries, { alert: quotaState.alert, block: quotaState.block });
    }

    function showTextDialog(title: string, message: string, size: "large" | "xlarge", options?: { readonly markdown?: boolean }): void {
      const close = () => context.ui.dialog.clear();
      context.ui.dialog.show(() => {
        const scrollRef: { current: any } = { current: undefined };
        context.keymap.layer(() => ({
          mode: "modal",
          commands: [
            { bind: "up", title: "Scroll up", group: "Dialog", run: () => scrollRef.current?.scrollBy?.(-1) },
            { bind: "down", title: "Scroll down", group: "Dialog", run: () => scrollRef.current?.scrollBy?.(1) },
            { bind: "k", title: "Scroll up", group: "Dialog", run: () => scrollRef.current?.scrollBy?.(-1) },
            { bind: "j", title: "Scroll down", group: "Dialog", run: () => scrollRef.current?.scrollBy?.(1) },
            { bind: "pageup", title: "Page up", group: "Dialog", run: () => scrollRef.current?.scrollBy?.(-12) },
            { bind: "pagedown", title: "Page down", group: "Dialog", run: () => scrollRef.current?.scrollBy?.(12) },
            { bind: "home", title: "Scroll to top", group: "Dialog", run: () => scrollRef.current?.scrollTo?.(0) },
            { bind: "end", title: "Scroll to bottom", group: "Dialog", run: () => scrollRef.current?.scrollTo?.(scrollRef.current?.scrollHeight ?? 9999) },
            { bind: "return", title: formatDialogCloseTitle(title), group: "Dialog", run: close },
          ],
        }));

        let mdNode: any;
        if (options?.markdown && markdownSyntaxStyle) {
          try {
            mdNode = createElement("markdown");
            setProp(mdNode, "syntaxStyle", markdownSyntaxStyle);
            setProp(mdNode, "content", message);
            setProp(mdNode, "conceal", true);
            effect(() => setProp(mdNode, "fg", mutedColor()));
          } catch {
            mdNode = undefined;
          }
        }

        return (
          <box flexDirection="column" paddingLeft={3} paddingRight={3} paddingBottom={1} gap={1}>
            <box flexDirection="row" justifyContent="space-between">
              <text fg={baseText()}>{title}</text>
              <text flexShrink={0} fg={mutedColor()} onMouseUp={close}>esc</text>
            </box>
            <scrollbox ref={(el: any) => (scrollRef.current = el)} maxHeight={Math.max(8, (context.renderer?.height ?? 32) - 8)} contentOptions={{ minHeight: 0 }} scrollbarOptions={{ visible: true }}>
              {mdNode ?? <text wrapMode="word" fg={mutedColor()}>{message}</text>}
            </scrollbox>
            <box flexDirection="row" justifyContent="space-between" alignItems="center">
              <text fg={mutedColor()}>↑/↓ scroll · enter close</text>
              <box paddingLeft={3} paddingRight={3} onMouseUp={close} backgroundColor={context.theme.background.action.primary.focused}>
                <text fg={context.theme.text.action.primary.focused}>ok</text>
              </box>
            </box>
          </box>
        );
      });
      context.ui.dialog.set({ size, centered: true });
    }

    async function runStatus(verbose = false): Promise<void> {
      const sessionID = currentSessionID();
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      try {
        const res = parseStatusResponse(await rpc.status({ ...(sessionID ? { sessionID } : {}), ...(verbose ? { verbose: true } : {}) }, currentRpcOptions(sessionID)));
        if (res.block) applyBlockState(res.block);
        showTextDialog(title, res.markdown ?? res.summary, verbose ? "xlarge" : "large", { markdown: true });
      } catch (err) {
        toast(title, formatRpcError(err), "error");
      }
    }

    async function runQuota(sessionID?: string): Promise<void> {
      const seq = quotaSeq.next();
      try {
        const res = parseQuotaResponse(await rpc.quota({}, currentRpcOptions(sessionID ?? currentSessionID())));
        if (quotaSeq.isLatest(seq)) {
          lastRefreshedAt = Date.now();
          applyQuota(res.entries);
        }
        showTextDialog("Antigravity Quota", formatQuotaDialogMessage(res.entries, res.text), "large", { markdown: false });
      } catch (err) {
        if (quotaSeq.isLatest(seq)) {
          lastRefreshedAt = Date.now();
          applyQuotaError(err);
        }
        toast("Antigravity Quota", formatRpcError(err), "error");
      }
    }

    async function runRefresh(): Promise<void> {
      const sessionID = currentSessionID();
      if (!sessionID) {
        toast(undefined, "Open a session first to refresh its Antigravity ACP session.", "warning");
        return;
      }
      try {
        await rpc.reset({ sessionID }, currentRpcOptions(sessionID));
        setRequiresRefresh(false);
        toast(undefined, "Antigravity ACP session refreshed. Your OpenCode chat history is preserved; the next message will start a fresh ACP session with recent chat context carried over (up to 64 KB).", "success");
      } catch (err) {
        toast(undefined, formatRpcError(err), "error");
      }
    }

    async function runCheckForUpdates(options: { readonly manual: boolean }): Promise<void> {
      const location = currentLocation();
      const locInput = location ? { location } : undefined;
      await runAgyUpdateFlow(
        {
          isAborted: () => disposed,
          getStatus: () => updateStatus,
          setStatus: (s) => { updateStatus = s; },
          listPlugins: () => context.client.plugin.list(locInput),
          checkPlugin: (target) => context.client.plugin.check({ ...(location ? { location } : {}), target }),
          updatePlugin: (target) => context.client.plugin.update({ ...(location ? { location } : {}), targets: [target] }),
          recordLastCheckedAt: async (nowMs) => {
            await setUpdatePrefs((draft) => { draft.lastCheckedAt = nowMs; }).catch(() => undefined);
          },
          showInfo: (m) => toast("Antigravity Updates", m, "info"),
          showAutoUpdateAvailable: (v) =>
            toast("Antigravity Update Available", `${formatUpdateAvailableMessage(v)} Run "Antigravity: Check for updates" to install.`, "info", 8000),
          confirmInstall: async (v) =>
            (await context.ui.dialog.confirm({
              title: "Antigravity Update Available",
              message: `${formatUpdateAvailableMessage(v)}\n\nInstall the update now? OpenCode will download the update and reload the plugin.`,
              label: { confirm: "Install update", cancel: "Later" },
            })) === true,
          showUpdating: () => toast("Antigravity Update", "Updating opencode-agy-client...", "info"),
          showUpdated: () => toast("Antigravity Update", "opencode-agy-client updated. Reopen TUI windows if needed for TUI changes.", "success"),
          showError: (m) => toast("Antigravity Updates", m, "error"),
        },
        options,
      );
    }

    async function commitSettingsPatch(patch: AgyUpdateSettingsInput, note?: string): Promise<boolean> {
      try {
        const res = parseSettingsChangedEvent(await rpc.updateSettings(patch, currentRpcOptions()));
        if (disposed || !res) return false;
        applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh });
        const msg = note ?? (res.requiresRefresh ? "Saved. Run Refresh ACP session for active sessions." : undefined);
        if (msg) toast("Antigravity Settings", msg, "info");
        return true;
      } catch (err) {
        if (!disposed) toast("Antigravity Settings", formatSettingsError(err), "error");
        return false;
      }
    }

    async function openMcpPicker(kind: AgyMcpListKind): Promise<void> {
      const meta = MCP_LIST_META[kind];
      let currentName: string | undefined;
      while (!disposed) {
        const snap = settingsSnapshot();
        if (!snap) return;
        const list = (snap.effective[meta.section] as unknown as Record<string, readonly string[]>)[meta.key] ?? [];
        const items = buildMcpServerPickerItems(snap.availableMcpServers, list, meta.mode);
        if (items.length === 0) {
          toast(meta.title, "No OpenCode MCP servers discovered.", "info");
          return;
        }
        const picked = await context.ui.dialog.select<string>({
          title: meta.title,
          placeholder: "Filter MCP servers...",
          current: currentName,
          options: items.map((item) => ({
            value: item.name,
            title: `${item.selected ? "[x] " : "[ ] "}${item.name}`,
            footer: item.selected ? "Selected" : "Off",
            description: item.detail,
          })),
        });
        if (!picked || disposed) return;
        currentName = picked;
        await commitSettingsPatch({ [meta.section]: { [meta.key]: toggleMcpServerInList(list, picked) } });
      }
    }

    async function confirmAndResetAll(): Promise<void> {
      const snap = settingsSnapshot();
      if (!snap || !hasAnySettingsOverride(snap.overrides)) {
        toast("Antigravity Settings", "Already using built-in defaults.", "info");
        return;
      }
      const ok = await context.ui.dialog.confirm({
        title: "Reset Antigravity Settings",
        message: "Clear all saved Antigravity settings and revert to defaults?",
        label: { confirm: "Reset", cancel: "Cancel" },
      });
      if (!ok || disposed) return;
      try {
        const res = parseSettingsChangedEvent(await rpc.resetSettings({}, currentRpcOptions()));
        if (disposed || !res) return;
        applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh });
        toast("Antigravity Settings", "Saved settings cleared.", "success");
      } catch (err) {
        if (!disposed) toast("Antigravity Settings", formatSettingsError(err), "error");
      }
    }

    async function openSettingsDialog(): Promise<void> {
      if (disposed) return;
      try {
        const fresh = parseSettingsSnapshot(await rpc.getSettings({}, currentRpcOptions()));
        if (disposed || !fresh) return;
        applySettingsSnapshot(fresh);
        if (fresh.legacyOptionsNotice) toast("Antigravity Settings", fresh.legacyOptionsNotice, "info", 8000);
      } catch (err) {
        if (!disposed) toast("Antigravity Settings", formatSettingsError(err), "error");
        return;
      }

      type DialogChoice = SettingsRowId | "refresh.now";
      let currentRow: DialogChoice | undefined;
      while (!disposed) {
        const snap = settingsSnapshot();
        if (!snap) return;

        let category: string | undefined;
        const options: Array<{ value: DialogChoice; title: string; footer?: string; description?: string; category?: string }> = [];
        if (requiresRefresh() && currentSessionID()) {
          options.push({
            value: "refresh.now",
            category: "Pending Session Refresh",
            title: "Apply changes to active session",
            footer: "Run /agy-refresh",
            description: "Bridge or auth changes need an ACP session refresh in this chat.",
          });
        }
        for (const item of buildSettingsMenuRows(snap)) {
          if (item.kind === "section") {
            category = item.title;
            continue;
          }
          options.push({
            value: item.id,
            title: `${item.label}${item.overridden ? " *" : ""}`,
            footer: item.value,
            description: item.description,
            ...(category ? { category } : {}),
          });
        }

        let triggerResetAll = false;
        const selected = await context.ui.dialog.select<DialogChoice>({
          title: "Antigravity Settings",
          placeholder: "Filter settings...",
          current: currentRow,
          options,
          actions: [{ bind: "r", title: "Reset all", side: "right", selection: "none", onTrigger: () => { triggerResetAll = true; context.ui.dialog.clear(); } }],
        });

        if (disposed) return;
        if (triggerResetAll) {
          await confirmAndResetAll();
          continue;
        }
        if (!selected) return;
        currentRow = selected;

        if (selected === "refresh.now") {
          await runRefresh();
          continue;
        }
        if (selected === "updates.checkNow") {
          await runCheckForUpdates({ manual: true });
          return;
        }
        if (selected === "reset.all") {
          await confirmAndResetAll();
          continue;
        }
        if (selected === "quotaBridge.token.clear") {
          await commitSettingsPatch({ quotaBridge: { token: null } }, "Cleared saved quota bridge token.");
          continue;
        }
        if (selected === "quotaBridge.port") {
          if (snap.quotaBridgePort.readOnly) {
            toast("Quota Bridge Port", "Read-only while OPENCODE_AGY_QUOTA_BRIDGE_PORT is set.", "info");
            continue;
          }
          const raw = await context.ui.dialog.prompt({
            title: "Quota Bridge Port",
            description: "Enter a localhost port (1-65535), or 0 for Auto.",
            value: snap.quotaBridgePort.port > 0 ? String(snap.quotaBridgePort.port) : "0",
          });
          if (raw === undefined || disposed) continue;
          const parsed = validateQuotaBridgePortInput(raw);
          if (parsed.ok === false) {
            toast("Quota Bridge Port", parsed.message, "error");
            continue;
          }
          await commitSettingsPatch(
            { quotaBridge: { port: parsed.port === 0 ? null : parsed.port } },
            parsed.port === 0 ? "Quota bridge port set to Auto." : `Quota bridge port set to ${parsed.port}.`,
          );
          continue;
        }
        if (selected === "quotaBridge.token") {
          if (snap.quotaBridgeToken.readOnly) {
            toast("Quota Bridge Token", "Read-only while OPENCODE_AGY_QUOTA_BRIDGE_TOKEN is set.", "info");
            continue;
          }
          const raw = await context.ui.dialog.prompt({
            title: "Quota Bridge Access Token",
            description: "Enter at least 32 characters (no surrounding whitespace), or submit empty to clear.",
            placeholder: "Leave empty to clear saved token",
          });
          if (raw === undefined || disposed) continue;
          if (raw.trim() === "") {
            await commitSettingsPatch({ quotaBridge: { token: null } }, "Cleared saved quota bridge token.");
            continue;
          }
          const parsed = validateQuotaBridgeTokenInput(raw);
          if (parsed.ok === false) {
            toast("Quota Bridge Token", parsed.message, "error");
            continue;
          }
          await commitSettingsPatch({ quotaBridge: { token: parsed.token } }, "Saved quota bridge token.");
          continue;
        }

        const submenuKind = SUBMENU_KINDS[selected];
        if (submenuKind) {
          await openMcpPicker(submenuKind);
          continue;
        }

        const ctrl = AGY_CONTROL_BY_ROW_ID.get(selected);
        if (!ctrl) continue;
        if (ctrl.kind === "switch") {
          const next = !ctrl.read(snap.effective);
          await commitSettingsPatch(ctrl.patch(next), ctrl.toastMessage?.(next));
        } else if (ctrl.options && ctrl.readSelect && ctrl.patchSelect) {
          const picked = await context.ui.dialog.select<string>({
            title: ctrl.tuiLabel,
            placeholder: "Choose option...",
            current: ctrl.readSelect(snap.effective),
            options: ctrl.options.map((opt) => ({ value: opt.value, title: opt.label })),
          });
          if (picked !== undefined && !disposed) await commitSettingsPatch(ctrl.patchSelect(picked));
        }
      }
    }

    const COMMAND_RUNNERS: Record<string, () => Promise<void>> = {
      status: () => runStatus(false),
      "status.verbose": () => runStatus(true),
      quota: () => runQuota(),
      refresh: () => runRefresh(),
      "update.check": () => runCheckForUpdates({ manual: true }),
      "update.auto": async () => {
        const next = !autoUpdateCheckEnabled();
        await commitSettingsPatch({ updates: { autoCheck: next } }, next ? "Automatic update checks enabled (checks every 24h)." : "Automatic update checks disabled.");
      },
    };

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agy-client.settings",
          title: "Antigravity: Settings",
          group: "Antigravity",
          palette: true as const,
          enabled: () => isSettingsCommandReachable(tuiOpts()),
          run: () => openSettingsDialog(),
        },
        ...AGY_COMMAND_DESCRIPTORS.map((descriptor) => ({
          id: `agy-client.${descriptor.id}`,
          title: descriptor.id === "update.auto" ? (autoUpdateCheckEnabled() ? AUTO_UPDATE_COMMAND_TITLES.on : AUTO_UPDATE_COMMAND_TITLES.off) : descriptor.title,
          group: descriptor.group,
          palette: true as const,
          enabled: () => areUtilityCommandsEnabled(tuiOpts()),
          run: COMMAND_RUNNERS[descriptor.id]!,
        })),
      ],
    }));

    const cleanups: Array<() => void> = [() => { disposed = true; }, () => quotaSeq.invalidate()];
    const shouldAutoUpdate = () => shouldRunAutoUpdateCheck({ autoCheck: autoUpdateCheckEnabled(), lastCheckedAt: updatePrefs.lastCheckedAt }, Date.now());
    if (shouldAutoUpdate()) {
      cleanups.push(scheduleAutoUpdateCheck({ shouldCheck: shouldAutoUpdate, run: () => void runCheckForUpdates({ manual: false }), isDisposed: () => disposed }));
    }

    cleanups.push(
      context.ui.slot({
        append: "prompt.footer",
        render: () => (
          <Show when={currentBadge()}>
            {(badge: () => QuotaBadgeView) => (
              <box
                flexDirection="row"
                alignItems="center"
                flexShrink={quotaPluginActive() ? 0 : undefined}
                paddingLeft={quotaPluginActive() ? 2 : 0}
                flexGrow={quotaPluginActive() ? 0 : 1}
                justifyContent={quotaPluginActive() ? undefined : "flex-end"}
              >
                <box flexDirection="row" flexShrink={0} onMouseUp={() => void runQuota()}>
                  <text fg={mutedColor()}>{badge().prefix}</text>
                  <text fg={quotaColor(badge().level)}>{badge().filled}</text>
                  <text fg={mutedColor()}>{badge().empty}</text>
                  <text fg={quotaColor(badge().level)}>{badge().pctText}</text>
                  <text fg={mutedColor()}>{badge().resetText}</text>
                </box>
              </box>
            )}
          </Show>
        ),
      }),
      context.ui.slot({
        append: "sidebar.content",
        render: (input) => (
          <Show when={currentSidebar()}>
            {(view: () => QuotaSidebarView) => (
              <box flexDirection="column" onMouseUp={() => void runQuota(input?.sessionID)}>
                <text fg={baseText()}>{view().title}</text>
                <Show when={view().rows.length > 0}>
                  <box flexDirection="column">
                    <For each={view().rows}>
                      {(row: QuotaSidebarRow) => (
                        <box flexDirection="column">
                          <box flexDirection="row" justifyContent="space-between">
                            <text fg={mutedColor()}>{row.label}</text>
                            <text flexShrink={0} fg={quotaColor(row.level)}>{row.pctText}</text>
                          </box>
                          <box flexDirection="row" justifyContent="space-between">
                            <box flexDirection="row" flexShrink={0}>
                              <text fg={quotaColor(row.level)}>{row.filled}</text>
                              <text fg={mutedColor()}>{row.empty}</text>
                            </box>
                            <Show when={row.resetText}>
                              <text flexShrink={0} fg={mutedColor()}>{row.resetText}</text>
                            </Show>
                          </box>
                        </box>
                      )}
                    </For>
                  </box>
                </Show>
                <Show when={view().alert}>
                  {(alert: () => QuotaSidebarAlert) => (
                    <box paddingTop={view().rows.length > 0 ? 1 : 0}>
                      <text wrapMode="word" fg={quotaColor(alert().level)}>{alert().text}</text>
                    </box>
                  )}
                </Show>
              </box>
            )}
          </Show>
        ),
      }),
      subscribeAgyRpcEvents(context.data, {
        onQuotaUpdated: (payload) => { quotaSeq.next(); lastRefreshedAt = payload.updatedAt; applyQuota(payload.entries); },
        onStateChanged: (block) => {
          const transition = nextBlockAlertState({ block: quotaState.block, alert: quotaState.alert }, { kind: "state_changed", block });
          quotaSeq.invalidate();
          applyBlockAlert(transition);
          if (transition.notice) toast(transition.notice.title, transition.notice.message, transition.notice.transition === "blocked" ? "warning" : "success");
          if (transition.resumed) {
            lastRefreshedAt = 0;
            if (isQuotaSurfaceActive() && context.ui.model.current()?.providerID === PROVIDER_ID) void refreshQuota({ force: true });
          }
        },
        onSessionReset: (payload) => {
          const active = currentSessionID();
          if (payload.sessionID && active && payload.sessionID !== active) return;
          quotaSeq.invalidate();
          applyBlockAlert(nextBlockAlertState({ block: quotaState.block, alert: quotaState.alert }, { kind: "session_reset" }));
          lastRefreshedAt = 0;
          toast("Antigravity", SESSION_RESET_TOAST_MESSAGE, "info");
        },
        onSettingsChanged: (event) => applySettingsSnapshot(event, { requiresRefresh: event.requiresRefresh }),
      }),
      subscribeServerReconnect(context.data, () => void syncAfterReconnect()),
      createRoot((dispose: () => void) => {
        createEffect(() => {
          if (quotaPollingActive() && (lastRefreshedAt === 0 || Date.now() - lastRefreshedAt >= QUOTA_REFRESH_INTERVAL_MS)) void refreshQuota();
        });
        return dispose;
      }),
    );

    const timer = setInterval(() => { if (quotaPollingActive()) void refreshQuota(); }, QUOTA_REFRESH_INTERVAL_MS);
    timer.unref?.();
    cleanups.push(() => clearInterval(timer));

    return () => {
      for (const cleanup of cleanups) {
        try { cleanup(); } catch {}
      }
    };
  },
});

import { createComponent, createElement, effect, insert, setProp } from "@opentui/solid";
import { Plugin } from "@opencode/plugin/tui";
import { For, Show, createEffect, createMemo, createRoot, createSignal } from "solid-js";
import { AgyRpc, type AgyBlockState, type AgySettingsSnapshot } from "./rpc.js";
import {
  applySettingsToTuiOptions,
  areUtilityCommandsEnabled,
  buildMcpServerPickerItems,
  buildSettingsMenuRows,
  createQuotaSequenceGuard,
  cycleAuthMethod,
  cycleQuotaIndicator,
  extractBlockStateFromRpcError,
  filterSettingsMenuItems,
  formatBlockTransitionNotice,
  formatDialogCloseTitle,
  formatQuotaBadge,
  formatQuotaDialogMessage,
  formatQuotaSidebar,
  formatRpcError,
  formatSettingsError,
  formatUpdateAvailableMessage,
  hasOpencodeQuotaPlugin,
  isBlockActive,
  isSettingsCommandReachable,
  moveSelectableIndex,
  parseBlockState,
  resolveTuiOptions,
  runAgyUpdateFlow,
  SESSION_RESET_TOAST_MESSAGE,
  shouldRunAutoUpdateCheck,
  shouldShowQuotaIndicator,
  subscribeAgyRpcEvents,
  subscribeServerReconnect,
  toggleMcpServerInList,
  validateQuotaBridgePortInput,
  validateQuotaBridgeTokenInput,
  type AgyMcpListKind,
  type AgyTuiOptions,
  type McpServerPickerItem,
  type PluginUpdateStatus,
  type QuotaBadgeLevel,
  type QuotaBadgeView,
  type QuotaEntryLike,
  type QuotaSidebarAlert,
  type QuotaSidebarRow,
  type QuotaSidebarView,
  type SettingsMenuItem,
  type SettingsRowId,
} from "./tui-helpers.js";

const PROVIDER_ID = "agy-client";
const QUOTA_REFRESH_MS = 5 * 60 * 1000;
const AUTO_UPDATE_DELAY_MS = 1500;

const MARKDOWN_SYNTAX_STYLES: Record<string, Record<string, boolean>> = {
  "markup.heading": { bold: true },
  "markup.heading.1": { bold: true },
  "markup.heading.2": { bold: true },
  "markup.heading.3": { bold: true },
  "markup.heading.4": { bold: true },
  "markup.heading.5": { bold: true },
  "markup.heading.6": { bold: true },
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

/**
 * Builds the syntax style the OpenTUI markdown renderable requires, or returns
 * undefined when the host runtime does not provide `@opentui/core`. The import
 * stays dynamic because the TUI host, not this plugin, supplies that peer module.
 */
async function loadMarkdownSyntaxStyle(scene: unknown): Promise<unknown> {
  if (!scene) return undefined;
  try {
    const mod: any = await import("@opentui/core");
    if (typeof mod?.SyntaxStyle?.fromStyles !== "function") return undefined;
    return mod.SyntaxStyle.fromStyles(MARKDOWN_SYNTAX_STYLES, scene);
  } catch {
    return undefined;
  }
}

export default Plugin.define({
  id: "opencode-agy-client.tui",
  async setup(context) {
    const rpc = context.client.rpc(AgyRpc);
    const serverStatus: any = await rpc.status({}).catch(() => undefined);
    const initialOpts: AgyTuiOptions = resolveTuiOptions({ tui: serverStatus?.tui });
    const initialBlock = parseBlockState(serverStatus?.block);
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
    const [settingsDialogGeneration, setSettingsDialogGeneration] = createSignal(0);
    const quotaSeq = createQuotaSequenceGuard();

    const [updatePrefs, setUpdatePrefs] = context.storage.store("agy-update-prefs", {
      initial: {
        lastCheckedAt: 0,
      },
    });

    function autoUpdateCheckEnabled(): boolean {
      return settingsSnapshot()?.effective.updates.autoCheck ?? true;
    }

    const [quotaState, updateQuotaState] = context.storage.memory("agy-quota-indicator", {
      initial: {
        entries: [] as QuotaEntryLike[],
        alert: undefined as string | undefined,
        block: undefined as AgyBlockState | undefined,
      },
    });

    if (initialBlock && isBlockActive(initialBlock)) {
      updateQuotaState((draft) => {
        draft.block = initialBlock;
        draft.alert = initialBlock.message;
      });
    }

    async function ensureQuotaPluginChecked(): Promise<void> {
      if (checkedQuotaPlugin || disposed) return;
      checkedQuotaPlugin = true;
      const location = context.location ?? context.data.location.default();
      const listed = await context.client.plugin.list({ location }).catch(() => undefined);
      if (!disposed) {
        setQuotaPluginActive(hasOpencodeQuotaPlugin(listed));
      }
    }

    function applySettingsSnapshot(snapshot: AgySettingsSnapshot, options?: { readonly requiresRefresh?: boolean }): void {
      setSettingsSnapshot(snapshot);
      const nextTui = applySettingsToTuiOptions(tuiOpts(), snapshot.effective.tui);
      setTuiOpts(nextTui);
      if (nextTui.quotaIndicator !== false) {
        void ensureQuotaPluginChecked();
      }
      if (options?.requiresRefresh) {
        setRequiresRefresh(true);
      }
    }

    const [initialSettings] = await Promise.all([
      rpc.getSettings({}).catch(() => undefined),
      initialOpts.quotaIndicator !== false ? ensureQuotaPluginChecked() : Promise.resolve(),
    ]);
    if (initialSettings) {
      applySettingsSnapshot(initialSettings);
    }

    function isQuotaIndicatorVisible(): boolean {
      return shouldShowQuotaIndicator(tuiOpts().quotaIndicator, quotaPluginActive());
    }

    function isSidebarVisible(): boolean {
      return tuiOpts().sidebar;
    }

    function isQuotaSurfaceActive(): boolean {
      return isQuotaIndicatorVisible() || isSidebarVisible();
    }

    function applyQuota(entries: readonly QuotaEntryLike[]): void {
      updateQuotaState((draft) => {
        draft.entries = Array.isArray(entries) ? entries.map((entry) => ({ ...entry })) : [];
        draft.alert = undefined;
        draft.block = undefined;
      });
    }

    function applyBlockState(block: AgyBlockState): void {
      quotaSeq.invalidate();
      updateQuotaState((draft) => {
        if (block.kind === "none") {
          draft.block = undefined;
          draft.alert = undefined;
        } else {
          draft.block = block;
          draft.alert = block.message;
        }
      });
    }

    function applyQuotaError(err: unknown): void {
      const block = extractBlockStateFromRpcError(err);
      updateQuotaState((draft) => {
        if (block.kind === "cooldown" || block.kind === "tos_disabled") {
          draft.block = block;
          draft.alert = block.message;
        } else {
          draft.block = undefined;
          draft.alert = block.message;
        }
      });
    }

    function isQuotaPollingPaused(): boolean {
      return isBlockActive(quotaState.block, Date.now());
    }

    function currentBadge(): QuotaBadgeView | undefined {
      if (!isQuotaIndicatorVisible()) return undefined;
      const model = context.ui.model.current();
      if (model?.providerID !== PROVIDER_ID) return undefined;
      return formatQuotaBadge(quotaState.entries, model.modelID, Date.now(), {
        block: quotaState.block,
        alert: quotaState.alert,
      });
    }

    function currentSidebar(): QuotaSidebarView | undefined {
      if (!isSidebarVisible()) return undefined;
      const model = context.ui.model.current();
      if (model?.providerID !== PROVIDER_ID) return undefined;
      return formatQuotaSidebar(quotaState.entries, {
        alert: quotaState.alert,
        block: quotaState.block,
      });
    }

    async function refreshQuota(options?: { readonly force?: boolean }): Promise<void> {
      if (!options?.force && (refreshingCount > 0 || isQuotaPollingPaused())) return;
      const seq = quotaSeq.next();
      refreshingCount += 1;
      try {
        const res = await rpc.quota({}, currentRpcOptions(currentSessionID()));
        if (!res || !quotaSeq.isLatest(seq)) return;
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
      const sessionID = currentSessionID();
      const rpcOpts = currentRpcOptions(sessionID);
      const [status, latestSettings] = await Promise.all([
        rpc.status({}, rpcOpts).catch(() => undefined) as Promise<any>,
        rpc.getSettings({}, rpcOpts).catch(() => undefined),
      ]);
      if (latestSettings) {
        applySettingsSnapshot(latestSettings);
      }
      if (status === undefined) {
        // The status RPC failed, so the existing block state stays authoritative.
        if (isBlockActive(quotaState.block, Date.now())) return;
      } else {
        const block = parseBlockState(status?.block);
        if (block) {
          applyBlockState(block);
          if (isBlockActive(block, Date.now())) return;
        }
      }
      if (isQuotaSurfaceActive() && context.ui.model.current()?.providerID === PROVIDER_ID) {
        await refreshQuota({ force: true });
      }
    }

    function currentSessionID(): string | undefined {
      const route = context.ui.router.current();
      return route?.type === "session" ? route.sessionID : undefined;
    }

    function currentLocation(sessionID?: string) {
      const resolvedSessionID = sessionID ?? currentSessionID();
      const sessionLocation = resolvedSessionID ? context.data.session.get(resolvedSessionID)?.location : undefined;
      return sessionLocation ?? context.location ?? context.data.location.default();
    }

    function currentRpcOptions(sessionID?: string): { readonly location: { readonly directory: string } } | undefined {
      const location = currentLocation(sessionID);
      return location?.directory ? { location: { directory: location.directory } } : undefined;
    }

    function quotaColor(level: QuotaBadgeLevel) {
      const text = context.theme.text;
      if (level === "low") return text.feedback?.error?.base ?? text.muted ?? text.base;
      if (level === "warn") return text.feedback?.warning?.base ?? text.muted ?? text.base;
      return text.feedback?.info?.base ?? text.feedback?.success?.base ?? text.base;
    }

    function mutedColor() {
      return context.theme.text.muted ?? context.theme.text.base;
    }

    function showTextDialog(
      title: string,
      message: string,
      size: "large" | "xlarge",
      options?: { readonly markdown?: boolean },
    ): void {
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
            {
              bind: "end",
              title: "Scroll to bottom",
              group: "Dialog",
              run: () => scrollRef.current?.scrollTo?.(scrollRef.current?.scrollHeight ?? 9999),
            },
            { bind: "return", title: formatDialogCloseTitle(title), group: "Dialog", run: close },
          ],
        }));

        const root = createElement("box");
        setProp(root, "flexDirection", "column");
        setProp(root, "paddingLeft", 3);
        setProp(root, "paddingRight", 3);
        setProp(root, "paddingBottom", 1);
        setProp(root, "gap", 1);

        const header = createElement("box");
        setProp(header, "flexDirection", "row");
        setProp(header, "justifyContent", "space-between");

        const titleEl = createElement("text");
        effect(() => setProp(titleEl, "fg", context.theme.text.base));
        insert(titleEl, title);

        const escEl = createElement("text");
        setProp(escEl, "flexShrink", 0);
        setProp(escEl, "onMouseUp", close);
        effect(() => setProp(escEl, "fg", mutedColor()));
        insert(escEl, "esc");

        insert(header, titleEl);
        insert(header, escEl);

        function createMarkdownEl(): any | undefined {
          if (!markdownSyntaxStyle) return undefined;
          try {
            const el = createElement("markdown");
            setProp(el, "syntaxStyle", markdownSyntaxStyle);
            setProp(el, "content", message);
            setProp(el, "conceal", true);
            effect(() => setProp(el, "fg", mutedColor()));
            return el;
          } catch {
            return undefined;
          }
        }

        const body = createElement("scrollbox");
        scrollRef.current = body;
        const maxHeight = Math.max(8, (context.renderer?.height ?? 32) - 8);
        setProp(body, "maxHeight", maxHeight);
        setProp(body, "contentOptions", { minHeight: 0 });
        setProp(body, "scrollbarOptions", { visible: true });

        const markdownEl = options?.markdown === true ? createMarkdownEl() : undefined;
        if (markdownEl) {
          insert(body, markdownEl);
        } else {
          const msgEl = createElement("text");
          setProp(msgEl, "wrapMode", "word");
          effect(() => setProp(msgEl, "fg", mutedColor()));
          insert(msgEl, message);
          insert(body, msgEl);
        }

        const footer = createElement("box");
        setProp(footer, "flexDirection", "row");
        setProp(footer, "justifyContent", "space-between");
        setProp(footer, "alignItems", "center");

        const hintEl = createElement("text");
        effect(() => setProp(hintEl, "fg", mutedColor()));
        insert(hintEl, "↑/↓ scroll · enter close");

        const okBtn = createElement("box");
        setProp(okBtn, "paddingLeft", 3);
        setProp(okBtn, "paddingRight", 3);
        setProp(okBtn, "onMouseUp", close);
        effect(() =>
          setProp(
            okBtn,
            "backgroundColor",
            context.theme.background?.action?.primary?.focused ?? context.theme.text.feedback?.info?.base,
          ),
        );

        const okText = createElement("text");
        effect(() => setProp(okText, "fg", context.theme.text?.action?.primary?.focused ?? context.theme.text.base));
        insert(okText, "ok");
        insert(okBtn, okText);

        insert(footer, hintEl);
        insert(footer, okBtn);

        insert(root, header);
        insert(root, body);
        insert(root, footer);
        return root;
      });
      context.ui.dialog.set({ size, centered: true });
    }

    async function runStatus(verbose = false): Promise<void> {
      const sessionID = currentSessionID();
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      try {
        const res: any = await rpc.status(
          {
            ...(sessionID ? { sessionID } : {}),
            ...(verbose ? { verbose: true } : {}),
          },
          currentRpcOptions(sessionID),
        );
        const block = parseBlockState(res?.block);
        if (block) applyBlockState(block);
        showTextDialog(
          title,
          res?.markdown ?? res?.summary ?? "No Antigravity status summary returned.",
          verbose ? "xlarge" : "large",
          { markdown: true },
        );
      } catch (err) {
        context.ui.toast.show({
          title,
          message: formatRpcError(err),
          variant: "error",
        });
      }
    }

    async function runQuota(sessionID?: string): Promise<void> {
      const seq = quotaSeq.next();
      let res: Awaited<ReturnType<typeof rpc.quota>>;
      try {
        res = await rpc.quota({}, currentRpcOptions(sessionID ?? currentSessionID()));
      } catch (err) {
        if (quotaSeq.isLatest(seq)) {
          lastRefreshedAt = Date.now();
          applyQuotaError(err);
        }
        context.ui.toast.show({
          title: "Antigravity Quota",
          message: formatRpcError(err),
          variant: "error",
        });
        return;
      }
      if (quotaSeq.isLatest(seq)) {
        lastRefreshedAt = Date.now();
        applyQuota(res.entries);
      }
      showTextDialog("Antigravity Quota", formatQuotaDialogMessage(res.entries, res.text), "large", {
        markdown: false,
      });
    }

    async function runRefresh(): Promise<void> {
      const sessionID = currentSessionID();
      if (!sessionID) {
        context.ui.toast.show({
          message: "Open a session first to refresh its Antigravity ACP session.",
          variant: "warning",
        });
        return;
      }
      try {
        await rpc.reset({ sessionID }, currentRpcOptions(sessionID));
        setRequiresRefresh(false);
        context.ui.toast.show({
          message: "Antigravity ACP session refreshed. Your OpenCode chat history is preserved; the next message will start a fresh ACP session with recent chat context carried over (up to 64 KB).",
          variant: "success",
        });
      } catch (err) {
        context.ui.toast.show({ message: formatRpcError(err), variant: "error" });
      }
    }

    async function runCheckForUpdates(options: { readonly manual: boolean }): Promise<void> {
      const location = currentLocation();
      const locationInput = location ? { location } : undefined;

      await runAgyUpdateFlow(
        {
          isAborted: () => disposed,
          getStatus: () => updateStatus,
          setStatus: (status) => {
            updateStatus = status;
          },
          listPlugins: () => context.client.plugin.list(locationInput),
          checkPlugin: (target) =>
            context.client.plugin.check({
              ...(location ? { location } : {}),
              target,
            }),
          updatePlugin: (target) =>
            context.client.plugin.update({
              ...(location ? { location } : {}),
              targets: [target],
            }),
          recordLastCheckedAt: async (nowMs) => {
            await setUpdatePrefs((draft) => {
              draft.lastCheckedAt = nowMs;
            }).catch(() => undefined);
          },
          showInfo: (message) => {
            context.ui.toast.show({
              title: "Antigravity Updates",
              message,
              variant: "info",
            });
          },
          showAutoUpdateAvailable: (version) => {
            context.ui.toast.show({
              title: "Antigravity Update Available",
              message: `${formatUpdateAvailableMessage(version)} Run "Antigravity: Check for updates" to install.`,
              variant: "info",
              duration: 8000,
            });
          },
          confirmInstall: async (version) => {
            const confirmed = await context.ui.dialog.confirm({
              title: "Antigravity Update Available",
              message: `${formatUpdateAvailableMessage(version)}\n\nInstall the update now? OpenCode will download the update and reload the plugin.`,
              label: {
                confirm: "Install update",
                cancel: "Later",
              },
            });
            return confirmed === true;
          },
          showUpdating: () => {
            context.ui.toast.show({
              title: "Antigravity Update",
              message: "Updating opencode-agy-client...",
              variant: "info",
            });
          },
          showUpdated: () => {
            context.ui.toast.show({
              title: "Antigravity Update",
              message: "opencode-agy-client updated. Reopen TUI windows if needed for TUI changes.",
              variant: "success",
            });
          },
          showError: (message) => {
            context.ui.toast.show({
              title: "Antigravity Updates",
              message,
              variant: "error",
            });
          },
        },
        options,
      );
    }

    async function toggleAutoUpdateCheck(): Promise<void> {
      const next = !autoUpdateCheckEnabled();
      const res = await rpc
        .updateSettings({ updates: { autoCheck: next } }, currentRpcOptions())
        .catch(() => undefined);
      if (disposed) return;
      if (!res) {
        context.ui.toast.show({
          title: "Antigravity Updates",
          message: "Could not change automatic update checks.",
          variant: "error",
        });
        return;
      }
      applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh });
      context.ui.toast.show({
        title: "Antigravity Updates",
        message: next
          ? "Automatic update checks enabled (checks every 24h)."
          : "Automatic update checks disabled.",
        variant: "info",
      });
    }

    function mcpListMeta(kind: AgyMcpListKind): {
      readonly title: string;
      readonly mode: "codeMode" | "mcpForward";
      readonly getList: (snap: AgySettingsSnapshot) => readonly string[];
      readonly buildUpdate: (next: readonly string[]) => Record<string, unknown>;
    } {
      switch (kind) {
        case "codeModeAllow":
          return {
            title: "Code Mode: Allowed MCP servers",
            mode: "codeMode",
            getList: (snap) => snap.effective.codeMode.mcpAllow,
            buildUpdate: (next) => ({ codeMode: { mcpAllow: next } }),
          };
        case "codeModeDeny":
          return {
            title: "Code Mode: Denied MCP servers",
            mode: "codeMode",
            getList: (snap) => snap.effective.codeMode.mcpDeny,
            buildUpdate: (next) => ({ codeMode: { mcpDeny: next } }),
          };
        case "mcpForwardAllow":
          return {
            title: "MCP Forward: Allowed servers",
            mode: "mcpForward",
            getList: (snap) => snap.effective.mcpForward.allow,
            buildUpdate: (next) => ({ mcpForward: { allow: next } }),
          };
        case "mcpForwardDeny":
          return {
            title: "MCP Forward: Denied servers",
            mode: "mcpForward",
            getList: (snap) => snap.effective.mcpForward.deny,
            buildUpdate: (next) => ({ mcpForward: { deny: next } }),
          };
      }
    }

    async function openSettingsDialog(resume?: {
      readonly selectedRowId?: SettingsRowId;
      readonly mcpView?: AgyMcpListKind;
      readonly error?: string;
      readonly notice?: string;
      readonly filter?: string;
      readonly scrollTop?: number;
    }): Promise<void> {
      if (disposed) return;
      const rpcOpts = currentRpcOptions();
      try {
        const fresh = await rpc.getSettings({}, rpcOpts);
        if (disposed) return;
        applySettingsSnapshot(fresh);
      } catch (err) {
        if (disposed) return;
        context.ui.toast.show({
          title: "Antigravity Settings",
          message: formatSettingsError(err),
          variant: "error",
        });
        return;
      }

      const initialSnap = settingsSnapshot();
      if (!initialSnap) return;
      const initialRows = filterSettingsMenuItems(buildSettingsMenuRows(initialSnap), resume?.filter ?? "");
      const resumeRowIndex = resume?.selectedRowId
        ? initialRows.findIndex((item) => item.kind === "row" && item.id === resume.selectedRowId)
        : -1;
      const startIndex = resumeRowIndex >= 0 ? resumeRowIndex : moveSelectableIndex(initialRows, -1, 1);
      const initialScrollTop = Math.max(0, resume?.scrollTop ?? 0);

      const generation = settingsDialogGeneration() + 1;
      setSettingsDialogGeneration(generation);
      const [dialogClosed, setDialogClosed] = createSignal(false);
      const isCurrentGeneration = () => !disposed && generation === settingsDialogGeneration();
      const isActiveDialog = () => isCurrentGeneration() && !dialogClosed();
      const close = () => {
        if (dialogClosed()) return;
        setDialogClosed(true);
        context.ui.dialog.clear();
      };

      context.ui.dialog.show(() => {
        const scrollRef: { current: any } = { current: undefined };
        const [activeMcpView, setActiveMcpView] = createSignal<AgyMcpListKind | undefined>(resume?.mcpView);
        const [selectedIndex, setSelectedIndex] = createSignal<number>(startIndex);
        const [mcpSelectedIndex, setMcpSelectedIndex] = createSignal<number>(0);
        const [busy, setBusy] = createSignal<boolean>(false);
        const [errorText, setErrorText] = createSignal<string | undefined>(resume?.error);
        const [noticeText, setNoticeText] = createSignal<string | undefined>(resume?.notice);
        const [filterText, setFilterText] = createSignal<string>(resume?.filter?.trim() ?? "");

        const menuItems = createMemo<readonly SettingsMenuItem[]>(() => {
          const snap = settingsSnapshot();
          return snap ? filterSettingsMenuItems(buildSettingsMenuRows(snap), filterText()) : [];
        });

        const mcpItems = createMemo<readonly McpServerPickerItem[]>(() => {
          const kind = activeMcpView();
          const snap = settingsSnapshot();
          if (!kind || !snap) return [];
          const meta = mcpListMeta(kind);
          return buildMcpServerPickerItems(snap.availableMcpServers, meta.getList(snap), meta.mode);
        });

        const selectedMainRow = createMemo(() => {
          const items = menuItems();
          const idx = selectedIndex();
          const item = items[idx];
          if (item?.kind === "row") return item;
          const fallback = moveSelectableIndex(items, -1, 1);
          return fallback >= 0 && items[fallback]?.kind === "row" ? items[fallback] : undefined;
        });

        function ensureSelectedMainValid(): void {
          const items = menuItems();
          const idx = selectedIndex();
          if (idx >= 0 && idx < items.length && items[idx]?.kind === "row") return;
          const fallback = moveSelectableIndex(items, Math.min(idx, items.length - 1), 1);
          if (fallback >= 0) setSelectedIndex(fallback);
        }

        // Keep the selection on a real row whenever the filter changes the visible list.
        createEffect(() => {
          filterText();
          ensureSelectedMainValid();
        });

        function currentScrollTop(): number {
          const el = scrollRef.current;
          return typeof el?.scrollTop === "number" ? el.scrollTop : 0;
        }

        function resumeContext(): {
          readonly filter: string;
          readonly scrollTop: number;
          readonly selectedRowId?: SettingsRowId;
          readonly mcpView?: AgyMcpListKind;
        } {
          const row = selectedMainRow();
          const mcpKind = activeMcpView();
          return {
            filter: filterText(),
            scrollTop: currentScrollTop(),
            ...(row ? { selectedRowId: row.id } : {}),
            ...(mcpKind ? { mcpView: mcpKind } : {}),
          };
        }

        async function promptFilterText(): Promise<void> {
          const resumeState = resumeContext();
          close();
          const raw = await context.ui.dialog.prompt({
            title: "Filter Antigravity Settings",
            description:
              "Type part of a setting name or value. Leave empty to show every setting. Press Esc to cancel.",
            placeholder: "For example: quota, MCP, token",
            value: filterText(),
          });
          if (!isCurrentGeneration()) return;
          if (raw === undefined) {
            void openSettingsDialog(resumeState);
            return;
          }
          void openSettingsDialog({ ...resumeState, filter: raw });
        }

        function moveSelection(delta: number): void {
          const mcpKind = activeMcpView();
          if (mcpKind) {
            const maxIdx = mcpItems().length; // last index is "Back to settings"
            const next = Math.max(0, Math.min(maxIdx, mcpSelectedIndex() + delta));
            setMcpSelectedIndex(next);
            scrollRef.current?.scrollBy?.(delta > 0 ? 1 : -1);
            return;
          }
          const items = menuItems();
          const next = moveSelectableIndex(items, selectedIndex(), delta);
          if (next >= 0) {
            setSelectedIndex(next);
            scrollRef.current?.scrollBy?.(delta > 0 ? 1 : -1);
          }
        }

        async function runSettingsMutation(
          operation: () => Promise<Awaited<ReturnType<typeof rpc.updateSettings>>>,
          successNotice?: string,
        ): Promise<void> {
          if (busy()) return;
          setBusy(true);
          setErrorText(undefined);
          setNoticeText(undefined);
          try {
            const res = await operation();
            if (disposed) return;
            applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh });
            ensureSelectedMainValid();
            if (successNotice) setNoticeText(successNotice);
          } catch (err) {
            if (!disposed) {
              setErrorText(formatSettingsError(err));
            }
          } finally {
            setBusy(false);
          }
        }

        async function promptAndSaveQuotaToken(): Promise<void> {
          const resumeState = resumeContext();
          close();
          const raw = await context.ui.dialog.prompt({
            title: "Set Quota Bridge Token",
            description:
              "Enter a token with at least 32 characters. Leave empty or press Esc to cancel. The raw token is never displayed after saving.",
            placeholder: "Minimum 32 characters",
          });
          if (!isCurrentGeneration()) return;
          if (raw === undefined || raw.trim() === "") {
            void openSettingsDialog({ ...resumeState, selectedRowId: "quotaBridge.token" });
            return;
          }
          const validated = validateQuotaBridgeTokenInput(raw);
          if (!validated.ok) {
            void openSettingsDialog({ ...resumeState, selectedRowId: "quotaBridge.token", error: validated.message });
            return;
          }
          try {
            const res = await rpc.updateSettings({ quotaBridge: { token: validated.token } }, currentRpcOptions());
            if (disposed) return;
            applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh });
            void openSettingsDialog({
              ...resumeState,
              selectedRowId: "quotaBridge.token",
              notice: "Quota bridge token saved.",
            });
          } catch (err) {
            if (!disposed) {
              void openSettingsDialog({
                ...resumeState,
                selectedRowId: "quotaBridge.token",
                error: formatSettingsError(err),
              });
            }
          }
        }

        async function promptAndSaveQuotaBridgePort(): Promise<void> {
          const resumeState = resumeContext();
          close();
          const raw = await context.ui.dialog.prompt({
            title: "Set Quota Bridge Port",
            description:
              "Enter an integer from 1 to 65535. Leave empty or enter 0 to use an automatic localhost port.",
            placeholder: "1-65535, or 0 for Auto",
          });
          if (!isCurrentGeneration()) return;
          if (raw === undefined) {
            void openSettingsDialog({ ...resumeState, selectedRowId: "quotaBridge.port" });
            return;
          }
          const validated = validateQuotaBridgePortInput(raw);
          if (!validated.ok) {
            void openSettingsDialog({ ...resumeState, selectedRowId: "quotaBridge.port", error: validated.message });
            return;
          }
          try {
            const res = await rpc.updateSettings({ quotaBridge: { port: validated.port } }, currentRpcOptions());
            if (disposed) return;
            applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh });
            void openSettingsDialog({
              ...resumeState,
              selectedRowId: "quotaBridge.port",
              notice: validated.port === null ? "Quota bridge port set to Auto." : "Quota bridge port saved.",
            });
          } catch (err) {
            if (!disposed) {
              void openSettingsDialog({
                ...resumeState,
                selectedRowId: "quotaBridge.port",
                error: formatSettingsError(err),
              });
            }
          }
        }

        async function confirmAndResetOverrides(): Promise<void> {
          const resumeState = resumeContext();
          close();
          const confirmed = await context.ui.dialog.confirm({
            title: "Reset Antigravity Settings",
            message: "Reset all saved settings back to built-in defaults?",
            label: {
              confirm: "Reset all settings",
              cancel: "Cancel",
            },
          });
          if (!isCurrentGeneration()) return;
          if (confirmed !== true) {
            void openSettingsDialog({ ...resumeState, selectedRowId: "reset.all" });
            return;
          }
          try {
            const res = await rpc.resetSettings({}, currentRpcOptions());
            if (disposed) return;
            applySettingsSnapshot(res, { requiresRefresh: res.requiresRefresh });
            void openSettingsDialog({
              ...resumeState,
              selectedRowId: "reset.all",
              notice:
                res.changedKeys.length > 0
                  ? "All saved settings were reset."
                  : "No saved settings were active.",
            });
          } catch (err) {
            if (!disposed) {
              void openSettingsDialog({
                ...resumeState,
                selectedRowId: "reset.all",
                error: formatSettingsError(err),
              });
            }
          }
        }

        function activateMainRow(row: Extract<SettingsMenuItem, { kind: "row" }>, direction: 1 | -1 = 1): void {
          const snap = settingsSnapshot();
          if (!snap || busy()) return;
          const eff = snap.effective;
          const optsForCall = currentRpcOptions();

          switch (row.id) {
            case "tui.quotaIndicator":
              void runSettingsMutation(() =>
                rpc.updateSettings(
                  { tui: { quotaIndicator: cycleQuotaIndicator(eff.tui.quotaIndicator, direction) } },
                  optsForCall,
                ),
              );
              return;
            case "tui.sidebar":
              void runSettingsMutation(() => rpc.updateSettings({ tui: { sidebar: !eff.tui.sidebar } }, optsForCall));
              return;
            case "tui.commands":
              void runSettingsMutation(() => rpc.updateSettings({ tui: { commands: !eff.tui.commands } }, optsForCall));
              return;
            case "gui.quotaPill":
              void runSettingsMutation(() =>
                rpc.updateSettings({ gui: { quotaPill: !eff.gui.quotaPill } }, optsForCall),
              );
              return;
            case "gui.commands":
              void runSettingsMutation(() => rpc.updateSettings({ gui: { commands: !eff.gui.commands } }, optsForCall));
              return;
            case "updates.autoCheck":
              void runSettingsMutation(() =>
                rpc.updateSettings({ updates: { autoCheck: !eff.updates.autoCheck } }, optsForCall),
              );
              return;
            case "updates.checkNow":
              close();
              void runCheckForUpdates({ manual: true });
              return;
            case "codeMode.enabled":
              void runSettingsMutation(() =>
                rpc.updateSettings({ codeMode: { enabled: !eff.codeMode.enabled } }, optsForCall),
              );
              return;
            case "skills":
              void runSettingsMutation(() => rpc.updateSettings({ skills: !eff.skills }, optsForCall));
              return;
            case "worktrees":
              void runSettingsMutation(() => rpc.updateSettings({ worktrees: !eff.worktrees }, optsForCall));
              return;
            case "quotaBridge.enabled":
              void runSettingsMutation(() =>
                rpc.updateSettings({ quotaBridge: { enabled: !eff.quotaBridge.enabled } }, optsForCall),
              );
              return;
            case "authMethod":
              void runSettingsMutation(() =>
                rpc.updateSettings({ authMethod: cycleAuthMethod(eff.authMethod, direction) }, optsForCall),
              );
              return;
            case "quotaBridge.port":
              if (snap.quotaBridgePort.readOnly) {
                setErrorText(
                  "Quota bridge port is read-only while OPENCODE_AGY_QUOTA_BRIDGE_PORT is set in the environment.",
                );
                return;
              }
              void promptAndSaveQuotaBridgePort();
              return;
            case "quotaBridge.token":
              if (snap.quotaBridgeToken.readOnly) {
                setErrorText(
                  "Quota bridge token is read-only while OPENCODE_AGY_QUOTA_BRIDGE_TOKEN is set in the environment.",
                );
                return;
              }
              void promptAndSaveQuotaToken();
              return;
            case "quotaBridge.token.clear":
              void runSettingsMutation(
                () => rpc.updateSettings({ quotaBridge: { token: null } }, optsForCall),
                "Quota bridge token cleared.",
              );
              return;
            case "codeMode.mcpAllow":
              setErrorText(undefined);
              setNoticeText(undefined);
              setActiveMcpView("codeModeAllow");
              setMcpSelectedIndex(0);
              return;
            case "codeMode.mcpDeny":
              setErrorText(undefined);
              setNoticeText(undefined);
              setActiveMcpView("codeModeDeny");
              setMcpSelectedIndex(0);
              return;
            case "mcpForward.enabled":
              void runSettingsMutation(() =>
                rpc.updateSettings({ mcpForward: { enabled: !eff.mcpForward.enabled } }, optsForCall),
              );
              return;
            case "mcpForward.allow":
              setErrorText(undefined);
              setNoticeText(undefined);
              setActiveMcpView("mcpForwardAllow");
              setMcpSelectedIndex(0);
              return;
            case "mcpForward.deny":
              setErrorText(undefined);
              setNoticeText(undefined);
              setActiveMcpView("mcpForwardDeny");
              setMcpSelectedIndex(0);
              return;
            case "reset.all":
              void confirmAndResetOverrides();
              return;
          }
        }

        function activateMcpIndex(idx: number): void {
          const kind = activeMcpView();
          const snap = settingsSnapshot();
          if (!kind || !snap || busy()) return;
          const list = mcpItems();
          if (idx >= list.length) {
            setActiveMcpView(undefined);
            return;
          }
          const item = list[idx];
          if (!item) return;
          const meta = mcpListMeta(kind);
          const nextList = toggleMcpServerInList(meta.getList(snap), item.name);
          void runSettingsMutation(() => rpc.updateSettings(meta.buildUpdate(nextList) as any, currentRpcOptions()));
        }

        function activateCurrent(direction: 1 | -1 = 1): void {
          if (activeMcpView()) {
            activateMcpIndex(mcpSelectedIndex());
            return;
          }
          const row = selectedMainRow();
          if (row) activateMainRow(row, direction);
        }

        context.keymap.layer(() => {
          const commands = [
            { bind: "up", title: "Previous setting", group: "Dialog", run: () => moveSelection(-1) },
            { bind: "k", title: "Previous setting", group: "Dialog", run: () => moveSelection(-1) },
            { bind: "down", title: "Next setting", group: "Dialog", run: () => moveSelection(1) },
            { bind: "j", title: "Next setting", group: "Dialog", run: () => moveSelection(1) },
            { bind: "pageup", title: "Page up", group: "Dialog", run: () => moveSelection(-6) },
            { bind: "pagedown", title: "Page down", group: "Dialog", run: () => moveSelection(6) },
            {
              bind: "home",
              title: "First setting",
              group: "Dialog",
              run: () => {
                if (activeMcpView()) {
                  setMcpSelectedIndex(0);
                } else {
                  const first = moveSelectableIndex(menuItems(), -1, 1);
                  if (first >= 0) setSelectedIndex(first);
                }
                scrollRef.current?.scrollTo?.(0);
              },
            },
            {
              bind: "end",
              title: "Last setting",
              group: "Dialog",
              run: () => {
                if (activeMcpView()) {
                  setMcpSelectedIndex(mcpItems().length);
                } else {
                  const items = menuItems();
                  const last = moveSelectableIndex(items, items.length, -1);
                  if (last >= 0) setSelectedIndex(last);
                }
                scrollRef.current?.scrollTo?.(scrollRef.current?.scrollHeight ?? 9999);
              },
            },
            {
              bind: "left",
              title: "Previous value / Back",
              group: "Dialog",
              run: () => {
                if (activeMcpView()) {
                  setActiveMcpView(undefined);
                  return;
                }
                const row = selectedMainRow();
                if (row?.cycleable) activateMainRow(row, -1);
              },
            },
            {
              bind: "right",
              title: "Next value / Open",
              group: "Dialog",
              run: () => {
                if (activeMcpView()) return;
                const row = selectedMainRow();
                if (row?.cycleable || row?.submenu) activateMainRow(row, 1);
              },
            },
            {
              bind: "/",
              title: "Filter settings",
              group: "Dialog",
              run: () => {
                if (activeMcpView()) return;
                void promptFilterText();
              },
            },
            {
              bind: "backspace",
              title: "Back to settings / Delete filter text",
              group: "Dialog",
              run: () => {
                if (activeMcpView()) {
                  setActiveMcpView(undefined);
                  return;
                }
                if (filterText()) {
                  setFilterText((current) => current.slice(0, -1));
                  scrollRef.current?.scrollTo?.(0);
                }
              },
            },
            {
              bind: "c",
              title: "Clear filter",
              group: "Dialog",
              run: () => {
                if (activeMcpView() || !filterText()) return;
                setFilterText("");
                scrollRef.current?.scrollTo?.(0);
              },
            },
            { bind: "return", title: "Toggle / Select", group: "Dialog", run: () => activateCurrent(1) },
            { bind: "space", title: "Toggle / Select", group: "Dialog", run: () => activateCurrent(1) },
          ];
          return {
            mode: "modal",
            enabled: isActiveDialog,
            commands: commands.map((command) => ({
              ...command,
              run: () => {
                if (isActiveDialog()) command.run();
              },
            })),
          };
        });

        const root = createElement("box");
        setProp(root, "flexDirection", "column");
        setProp(root, "paddingLeft", 3);
        setProp(root, "paddingRight", 3);
        setProp(root, "paddingBottom", 1);
        setProp(root, "gap", 1);

        // Header
        const header = createElement("box");
        setProp(header, "flexDirection", "row");
        setProp(header, "justifyContent", "space-between");

        const titleEl = createElement("text");
        effect(() => setProp(titleEl, "fg", context.theme.text.base));
        insert(titleEl, () => {
          const kind = activeMcpView();
          return kind ? `Antigravity Settings › ${mcpListMeta(kind).title}` : "Antigravity Settings";
        });

        const escEl = createElement("text");
        setProp(escEl, "flexShrink", 0);
        setProp(escEl, "onMouseUp", close);
        effect(() => setProp(escEl, "fg", mutedColor()));
        insert(escEl, "esc");

        insert(header, titleEl);
        insert(header, escEl);

        // Refresh banner
        const refreshBanner = createComponent(Show, {
          get when() {
            return requiresRefresh();
          },
          children: () => {
            const box = createElement("box");
            const txt = createElement("text");
            setProp(txt, "wrapMode", "word");
            effect(() => setProp(txt, "fg", quotaColor("warn")));
            insert(txt, "Bridge, MCP, or auth settings changed. Run /agy-refresh to apply to active sessions.");
            insert(box, txt);
            return box;
          },
        });

        // Legacy plugin options banner
        const legacyBanner = createComponent(Show, {
          get when() {
            return settingsSnapshot()?.legacyOptionsNotice;
          },
          children: (msg: () => string) => {
            const box = createElement("box");
            const txt = createElement("text");
            setProp(txt, "wrapMode", "word");
            effect(() => setProp(txt, "fg", quotaColor("warn")));
            insert(txt, () => msg());
            insert(box, txt);
            return box;
          },
        });

        // Error banner
        const errorBanner = createComponent(Show, {
          get when() {
            return errorText();
          },
          children: (msg: () => string) => {
            const box = createElement("box");
            const txt = createElement("text");
            setProp(txt, "wrapMode", "word");
            effect(() => setProp(txt, "fg", quotaColor("low")));
            insert(txt, () => `Error: ${msg()}`);
            insert(box, txt);
            return box;
          },
        });

        // Always a child of the dialog root: removing a dynamic child clears its siblings
        // through the renderer's insert cleanup, which otherwise empties the whole dialog.
        const filterBanner = createElement("box");
        setProp(filterBanner, "flexDirection", "row");
        effect(() => setProp(filterBanner, "visible", Boolean(filterText())));
        const filterBannerText = createElement("text");
        setProp(filterBannerText, "wrapMode", "word");
        effect(() => setProp(filterBannerText, "fg", mutedColor()));
        insert(filterBannerText, () => `Filter: ${filterText()} (press / to change, c to clear)`);
        insert(filterBanner, filterBannerText);

        // Notice banner
        const noticeBanner = createComponent(Show, {
          get when() {
            return noticeText();
          },
          children: (msg: () => string) => {
            const box = createElement("box");
            const txt = createElement("text");
            setProp(txt, "wrapMode", "word");
            effect(() => setProp(txt, "fg", quotaColor("ok")));
            insert(txt, () => msg());
            insert(box, txt);
            return box;
          },
        });

        // Scrollable body
        const body = createElement("scrollbox");
        scrollRef.current = body;
        const maxHeight = Math.max(10, (context.renderer?.height ?? 34) - 13);
        setProp(body, "maxHeight", maxHeight);
        setProp(body, "contentOptions", { minHeight: 0 });
        setProp(body, "scrollbarOptions", { visible: true });

        // Main view vs MCP server picker view
        const mainView = createComponent(Show, {
          get when() {
            return !activeMcpView();
          },
          children: () => {
            const listBox = createElement("box");
            setProp(listBox, "flexDirection", "column");
            const listWrap = createElement("box");
            setProp(listWrap, "flexDirection", "column");
            insert(
              listWrap,
              createComponent(For, {
                get each() {
                  return menuItems();
                },
                children: (item: SettingsMenuItem, index: () => number) => {
                  if (item.kind === "section") {
                    const secBox = createElement("box");
                    setProp(secBox, "flexDirection", "row");
                    setProp(secBox, "justifyContent", "space-between");
                    setProp(secBox, "paddingTop", index() === 0 ? 0 : 1);

                    const secTitle = createElement("text");
                    effect(() => setProp(secTitle, "fg", context.theme.text.base));
                    insert(secTitle, item.title);
                    insert(secBox, secTitle);

                    if (item.note) {
                      const secNote = createElement("text");
                      setProp(secNote, "flexShrink", 0);
                      effect(() => setProp(secNote, "fg", mutedColor()));
                      insert(secNote, item.note);
                      insert(secBox, secNote);
                    }
                    return secBox;
                  }

                  const rowBox = createElement("box");
                  setProp(rowBox, "flexDirection", "row");
                  setProp(rowBox, "justifyContent", "space-between");
                  setProp(rowBox, "paddingLeft", 1);
                  setProp(rowBox, "paddingRight", 1);
                  setProp(rowBox, "onMouseUp", () => {
                    setSelectedIndex(index());
                    activateMainRow(item, 1);
                  });
                  effect(() => {
                    const isFocused = selectedIndex() === index();
                    setProp(
                      rowBox,
                      "backgroundColor",
                      isFocused
                        ? (context.theme.background?.action?.primary?.focused ??
                            context.theme.text.feedback?.info?.base)
                        : undefined,
                    );
                  });

                  const leftEl = createElement("text");
                  effect(() => {
                    const isFocused = selectedIndex() === index();
                    setProp(
                      leftEl,
                      "fg",
                      isFocused
                        ? (context.theme.text?.action?.primary?.focused ?? context.theme.text.base)
                        : item.danger
                          ? quotaColor("low")
                          : item.disabled
                            ? mutedColor()
                            : context.theme.text.base,
                    );
                  });
                  insert(leftEl, () => {
                    const pointer = selectedIndex() === index() ? "▸ " : "  ";
                    const tag = item.overridden ? " *" : "";
                    return `${pointer}${item.label}${tag}`;
                  });

                  const rightEl = createElement("text");
                  setProp(rightEl, "flexShrink", 0);
                  effect(() => {
                    const isFocused = selectedIndex() === index();
                    setProp(
                      rightEl,
                      "fg",
                      isFocused
                        ? (context.theme.text?.action?.primary?.focused ?? context.theme.text.base)
                        : item.danger
                          ? quotaColor("low")
                          : mutedColor(),
                    );
                  });
                  insert(rightEl, item.value);

                  insert(rowBox, leftEl);
                  insert(rowBox, rightEl);
                  return rowBox;
                },
              }),
            );

            insert(listBox, listWrap);

            const emptyEl = createElement("text");
            setProp(emptyEl, "wrapMode", "word");
            effect(() => setProp(emptyEl, "fg", mutedColor()));
            effect(() => setProp(emptyEl, "visible", filterText().trim() !== "" && menuItems().length === 0));
            insert(
              emptyEl,
              () => `No settings match "${filterText()}". Press / to change the filter or c to clear it.`,
            );
            insert(listBox, emptyEl);
            return listBox;
          },
        });

        const mcpPickerView = createComponent(Show, {
          get when() {
            return activeMcpView();
          },
          children: () => {
            const listBox = createElement("box");
            setProp(listBox, "flexDirection", "column");

            insert(
              listBox,
              createComponent(Show, {
                get when() {
                  return mcpItems().length === 0;
                },
                children: () => {
                  const emptyEl = createElement("text");
                  setProp(emptyEl, "wrapMode", "word");
                  effect(() => setProp(emptyEl, "fg", mutedColor()));
                  insert(
                    emptyEl,
                    "No OpenCode MCP servers discovered and no entries configured in this list.",
                  );
                  return emptyEl;
                },
              }),
            );

            insert(
              listBox,
              createComponent(For, {
                get each() {
                  return mcpItems();
                },
                children: (srv: McpServerPickerItem, index: () => number) => {
                  const rowBox = createElement("box");
                  setProp(rowBox, "flexDirection", "row");
                  setProp(rowBox, "justifyContent", "space-between");
                  setProp(rowBox, "paddingLeft", 1);
                  setProp(rowBox, "paddingRight", 1);
                  setProp(rowBox, "onMouseUp", () => {
                    setMcpSelectedIndex(index());
                    activateMcpIndex(index());
                  });
                  effect(() => {
                    const isFocused = mcpSelectedIndex() === index();
                    setProp(
                      rowBox,
                      "backgroundColor",
                      isFocused
                        ? (context.theme.background?.action?.primary?.focused ??
                            context.theme.text.feedback?.info?.base)
                        : undefined,
                    );
                  });

                  const leftEl = createElement("text");
                  effect(() => {
                    const isFocused = mcpSelectedIndex() === index();
                    setProp(
                      leftEl,
                      "fg",
                      isFocused
                        ? (context.theme.text?.action?.primary?.focused ?? context.theme.text.base)
                        : srv.stale
                          ? quotaColor("warn")
                          : context.theme.text.base,
                    );
                  });
                  insert(leftEl, () => {
                    const pointer = mcpSelectedIndex() === index() ? "▸ " : "  ";
                    const mark = srv.selected ? "[x]" : "[ ]";
                    return `${pointer}${mark} ${srv.name}`;
                  });

                  const rightEl = createElement("text");
                  setProp(rightEl, "flexShrink", 0);
                  effect(() => {
                    const isFocused = mcpSelectedIndex() === index();
                    setProp(
                      rightEl,
                      "fg",
                      isFocused
                        ? (context.theme.text?.action?.primary?.focused ?? context.theme.text.base)
                        : srv.stale
                          ? quotaColor("warn")
                          : mutedColor(),
                    );
                  });
                  insert(rightEl, srv.detail);

                  insert(rowBox, leftEl);
                  insert(rowBox, rightEl);
                  return rowBox;
                },
              }),
            );

            // Back row at the bottom of MCP picker
            const backRow = createElement("box");
            setProp(backRow, "flexDirection", "row");
            setProp(backRow, "paddingLeft", 1);
            setProp(backRow, "paddingRight", 1);
            setProp(backRow, "paddingTop", 1);
            setProp(backRow, "onMouseUp", () => setActiveMcpView(undefined));
            effect(() => {
              const isFocused = mcpSelectedIndex() === mcpItems().length;
              setProp(
                backRow,
                "backgroundColor",
                isFocused
                  ? (context.theme.background?.action?.primary?.focused ?? context.theme.text.feedback?.info?.base)
                  : undefined,
              );
            });
            const backText = createElement("text");
            effect(() => {
              const isFocused = mcpSelectedIndex() === mcpItems().length;
              setProp(
                backText,
                "fg",
                isFocused
                  ? (context.theme.text?.action?.primary?.focused ?? context.theme.text.base)
                  : mutedColor(),
              );
            });
            insert(backText, () => {
              const pointer = mcpSelectedIndex() === mcpItems().length ? "▸ " : "  ";
              return `${pointer}← Back to settings`;
            });
            insert(backRow, backText);
            insert(listBox, backRow);

            return listBox;
          },
        });

        insert(body, mainView);
        insert(body, mcpPickerView);

        // Selected item description line
        const detailEl = createElement("text");
        setProp(detailEl, "wrapMode", "word");
        effect(() => setProp(detailEl, "fg", mutedColor()));
        insert(detailEl, () => {
          if (busy()) return "Saving settings…";
          const mcpKind = activeMcpView();
          if (mcpKind) {
            const list = mcpItems();
            const idx = mcpSelectedIndex();
            const srv = list[idx];
            if (!srv) return "Return to the Antigravity settings list.";
            if (srv.stale) {
              return `"${srv.name}" is not currently in OpenCode MCP config. Press Enter/Space to remove this stale entry.`;
            }
            return `Press Enter/Space to ${srv.selected ? "remove" : "add"} "${srv.name}" (${srv.detail}).`;
          }
          const row = selectedMainRow();
          if (!row && filterText().trim() !== "") {
            return `No settings match "${filterText()}". Press / to change the filter or c to clear it.`;
          }
          return row ? `${row.description}${row.overridden ? " (* saved setting)" : ""}` : "";
        });

        // Footer
        const footer = createElement("box");
        setProp(footer, "flexDirection", "row");
        setProp(footer, "justifyContent", "space-between");
        setProp(footer, "alignItems", "center");

        const hintEl = createElement("text");
        effect(() => setProp(hintEl, "fg", mutedColor()));
        insert(hintEl, () => {
          if (activeMcpView()) {
            return "↑/↓ navigate · enter/space toggle · backspace/← back · esc close";
          }
          if (filterText()) {
            return "↑/↓ navigate · / change filter · backspace delete · c clear filter · esc close";
          }
          return "↑/↓ navigate · enter/space toggle · ←/→ cycle · / filter · esc close";
        });

        const closeBtn = createElement("box");
        setProp(closeBtn, "paddingLeft", 3);
        setProp(closeBtn, "paddingRight", 3);
        setProp(closeBtn, "onMouseUp", close);
        effect(() =>
          setProp(
            closeBtn,
            "backgroundColor",
            context.theme.background?.action?.primary?.focused ?? context.theme.text.feedback?.info?.base,
          ),
        );

        const closeText = createElement("text");
        effect(() => setProp(closeText, "fg", context.theme.text?.action?.primary?.focused ?? context.theme.text.base));
        insert(closeText, "close");
        insert(closeBtn, closeText);

        insert(footer, hintEl);
        insert(footer, closeBtn);

        insert(root, header);
        insert(root, filterBanner);
        insert(root, legacyBanner);
        insert(root, refreshBanner);
        insert(root, errorBanner);
        insert(root, noticeBanner);
        insert(root, body);
        insert(root, detailEl);
        insert(root, footer);
        if (initialScrollTop > 0) {
          setTimeout(() => {
            if (disposed) return;
            scrollRef.current?.scrollTo?.(initialScrollTop);
          }, 0);
        }
        return root;
      }, () => {
        setDialogClosed(true);
      });
      context.ui.dialog.set({ size: "xlarge", centered: true });
    }

    context.keymap.layer(() => {
      const current = tuiOpts();
      const commands: Array<{
        readonly id: string;
        readonly title: string;
        readonly group: string;
        readonly palette: true;
        readonly run: () => void | Promise<void>;
      }> = [];
      if (isSettingsCommandReachable(current)) {
        commands.push({
          id: "agy-client.settings",
          title: "Antigravity: Settings",
          group: "Antigravity",
          palette: true,
          run: () => openSettingsDialog(),
        });
      }
      if (areUtilityCommandsEnabled(current)) {
        commands.push(
          {
            id: "agy-client.status",
            title: "Antigravity: Show status",
            group: "Antigravity",
            palette: true,
            run: () => runStatus(false),
          },
          {
            id: "agy-client.status.verbose",
            title: "Antigravity: Show verbose status",
            group: "Antigravity",
            palette: true,
            run: () => runStatus(true),
          },
          {
            id: "agy-client.quota",
            title: "Antigravity: Show quota",
            group: "Antigravity",
            palette: true,
            run: () => runQuota(),
          },
          {
            id: "agy-client.refresh",
            title: "Antigravity: Refresh ACP session",
            group: "Antigravity",
            palette: true,
            run: runRefresh,
          },
          {
            id: "agy-client.update.check",
            title: "Antigravity: Check for updates",
            group: "Antigravity",
            palette: true,
            run: () => runCheckForUpdates({ manual: true }),
          },
          {
            id: "agy-client.update.auto",
            title: autoUpdateCheckEnabled()
              ? "Antigravity: Automatic update checks (On)"
              : "Antigravity: Automatic update checks (Off)",
            group: "Antigravity",
            palette: true,
            run: () => toggleAutoUpdateCheck(),
          },
        );
      }
      return {
        mode: "global",
        commands,
      };
    });

    const cleanups: Array<() => void> = [
      () => {
        disposed = true;
      },
      () => quotaSeq.invalidate(),
    ];

    function shouldAutoUpdateCheck(): boolean {
      return shouldRunAutoUpdateCheck(
        { autoCheck: autoUpdateCheckEnabled(), lastCheckedAt: updatePrefs.lastCheckedAt },
        Date.now(),
      );
    }

    if (shouldAutoUpdateCheck()) {
      const autoUpdateTimer = setTimeout(() => {
        if (!disposed && shouldAutoUpdateCheck()) {
          void runCheckForUpdates({ manual: false });
        }
      }, AUTO_UPDATE_DELAY_MS);
      autoUpdateTimer.unref?.();
      cleanups.push(() => clearTimeout(autoUpdateTimer));
    }

    const disposeSlot = context.ui.slot({
      append: "prompt.footer",
      render: () =>
        createComponent(Show, {
          get when() {
            return currentBadge();
          },
          children: (badge: () => QuotaBadgeView) => {
            const wrapper = createElement("box");
            setProp(wrapper, "flexDirection", "row");
            setProp(wrapper, "alignItems", "center");
            effect(() => {
              if (quotaPluginActive()) {
                setProp(wrapper, "flexShrink", 0);
                setProp(wrapper, "paddingLeft", 2);
                setProp(wrapper, "flexGrow", 0);
                setProp(wrapper, "justifyContent", undefined);
              } else {
                setProp(wrapper, "flexShrink", undefined);
                setProp(wrapper, "paddingLeft", 0);
                setProp(wrapper, "flexGrow", 1);
                setProp(wrapper, "justifyContent", "flex-end");
              }
            });

              const inner = createElement("box");
              setProp(inner, "flexDirection", "row");
              setProp(inner, "flexShrink", 0);
              setProp(inner, "onMouseUp", () => {
                void runQuota();
              });

              const prefixEl = createElement("text");
              effect(() => setProp(prefixEl, "fg", mutedColor()));
              insert(prefixEl, () => badge().prefix);

              const filledEl = createElement("text");
              effect(() => setProp(filledEl, "fg", quotaColor(badge().level)));
              insert(filledEl, () => badge().filled);

              const emptyEl = createElement("text");
              effect(() => setProp(emptyEl, "fg", mutedColor()));
              insert(emptyEl, () => badge().empty);

              const pctEl = createElement("text");
              effect(() => setProp(pctEl, "fg", quotaColor(badge().level)));
              insert(pctEl, () => badge().pctText);

              const resetEl = createElement("text");
              effect(() => setProp(resetEl, "fg", mutedColor()));
              insert(resetEl, () => badge().resetText);

              insert(inner, prefixEl);
              insert(inner, filledEl);
              insert(inner, emptyEl);
              insert(inner, pctEl);
              insert(inner, resetEl);
              insert(wrapper, inner);
              return wrapper;
            },
          }),
      });
    if (typeof disposeSlot === "function") cleanups.push(disposeSlot);

    const disposeSidebarSlot = context.ui.slot({
      append: "sidebar.content",
        render: (input) =>
          createComponent(Show, {
            get when() {
              return currentSidebar();
            },
            children: (view: () => QuotaSidebarView) => {
              const section = createElement("box");
              setProp(section, "flexDirection", "column");
              setProp(section, "onMouseUp", () => {
                void runQuota(input?.sessionID);
              });

              const titleEl = createElement("text");
              effect(() => setProp(titleEl, "fg", context.theme.text.base));
              insert(titleEl, () => view().title);

              const rowsWrap = createElement("box");
              setProp(rowsWrap, "flexDirection", "column");
              insert(
                rowsWrap,
                createComponent(Show, {
                  get when() {
                    return view().rows.length > 0;
                  },
                  children: () => {
                    const list = createElement("box");
                    setProp(list, "flexDirection", "column");
                    insert(
                      list,
                      createComponent(For, {
                        get each() {
                          return view().rows;
                        },
                        children: (row: QuotaSidebarRow) => {
                          const rowBox = createElement("box");
                          setProp(rowBox, "flexDirection", "column");

                          const topLine = createElement("box");
                          setProp(topLine, "flexDirection", "row");
                          setProp(topLine, "justifyContent", "space-between");

                          const labelEl = createElement("text");
                          effect(() => setProp(labelEl, "fg", mutedColor()));
                          insert(labelEl, row.label);

                          const pctEl = createElement("text");
                          setProp(pctEl, "flexShrink", 0);
                          effect(() => setProp(pctEl, "fg", quotaColor(row.level)));
                          insert(pctEl, row.pctText);

                          insert(topLine, labelEl);
                          insert(topLine, pctEl);

                          const bottomLine = createElement("box");
                          setProp(bottomLine, "flexDirection", "row");
                          setProp(bottomLine, "justifyContent", "space-between");

                          const barBox = createElement("box");
                          setProp(barBox, "flexDirection", "row");
                          setProp(barBox, "flexShrink", 0);

                          const filledEl = createElement("text");
                          effect(() => setProp(filledEl, "fg", quotaColor(row.level)));
                          insert(filledEl, row.filled);

                          const emptyEl = createElement("text");
                          effect(() => setProp(emptyEl, "fg", mutedColor()));
                          insert(emptyEl, row.empty);

                          insert(barBox, filledEl);
                          insert(barBox, emptyEl);
                          insert(bottomLine, barBox);

                          if (row.resetText) {
                            const resetEl = createElement("text");
                            setProp(resetEl, "flexShrink", 0);
                            effect(() => setProp(resetEl, "fg", mutedColor()));
                            insert(resetEl, row.resetText);
                            insert(bottomLine, resetEl);
                          }

                          insert(rowBox, topLine);
                          insert(rowBox, bottomLine);
                          return rowBox;
                        },
                      }),
                    );
                    return list;
                  },
                }),
              );

              const alertWrap = createElement("box");
              setProp(alertWrap, "flexDirection", "column");
              insert(
                alertWrap,
                createComponent(Show, {
                  get when() {
                    return view().alert;
                  },
                  children: (alert: () => QuotaSidebarAlert) => {
                    const alertBox = createElement("box");
                    effect(() => setProp(alertBox, "paddingTop", view().rows.length > 0 ? 1 : 0));

                    const alertEl = createElement("text");
                    setProp(alertEl, "wrapMode", "word");
                    effect(() => setProp(alertEl, "fg", quotaColor(alert().level)));
                    insert(alertEl, () => alert().text);

                    insert(alertBox, alertEl);
                    return alertBox;
                  },
                }),
              );

              insert(section, titleEl);
              insert(section, rowsWrap);
              insert(section, alertWrap);
              return section;
            },
          }),
      });
    if (typeof disposeSidebarSlot === "function") cleanups.push(disposeSidebarSlot);

    cleanups.push(
      subscribeAgyRpcEvents(context.data, {
        onQuotaUpdated: (payload) => {
          quotaSeq.next();
          lastRefreshedAt = payload.updatedAt;
          applyQuota(payload.entries);
        },
        onStateChanged: (block) => {
          const wasBlocked = isBlockActive(quotaState.block, Date.now());
          const transition = formatBlockTransitionNotice(quotaState.block, block, Date.now());
          applyBlockState(block);
          if (transition) {
            context.ui.toast.show({
              title: transition.title,
              message: transition.message,
              variant: transition.transition === "blocked" ? "warning" : "success",
            });
          }
          if (block.kind === "none" && wasBlocked) {
            lastRefreshedAt = 0;
            if (isQuotaSurfaceActive() && context.ui.model.current()?.providerID === PROVIDER_ID) {
              void refreshQuota({ force: true });
            }
          }
        },
        onSessionReset: (payload) => {
          const activeSessionID = currentSessionID();
          if (payload.sessionID && activeSessionID && payload.sessionID !== activeSessionID) return;
          quotaSeq.invalidate();
          updateQuotaState((draft) => {
            // A ToS disable latch is identity-level, so a session reset must not clear it.
            if (draft.block?.kind === "tos_disabled") return;
            draft.block = undefined;
            draft.alert = undefined;
          });
          lastRefreshedAt = 0;
          context.ui.toast.show({
            title: "Antigravity",
            message: SESSION_RESET_TOAST_MESSAGE,
            variant: "info",
          });
        },
        onSettingsChanged: (event) => {
          applySettingsSnapshot(event, { requiresRefresh: event.requiresRefresh });
        },
      }),
    );

    cleanups.push(
      subscribeServerReconnect(context.data, () => {
        void syncAfterReconnect();
      }),
    );

    const disposeModelWatch = createRoot((dispose) => {
      createEffect(() => {
        if (
          isQuotaSurfaceActive() &&
          context.ui.model.current()?.providerID === PROVIDER_ID &&
          !isQuotaPollingPaused() &&
          (lastRefreshedAt === 0 || Date.now() - lastRefreshedAt >= QUOTA_REFRESH_MS)
        ) {
          void refreshQuota();
        }
      });
      return dispose;
    });
    cleanups.push(disposeModelWatch);

    const timer = setInterval(() => {
      if (isQuotaSurfaceActive() && context.ui.model.current()?.providerID === PROVIDER_ID && !isQuotaPollingPaused()) {
        void refreshQuota();
      }
    }, QUOTA_REFRESH_MS);
    timer.unref?.();
    cleanups.push(() => clearInterval(timer));

    return () => {
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          // A failing cleanup must not stop the remaining timers and subscriptions.
        }
      }
    };
  },
});

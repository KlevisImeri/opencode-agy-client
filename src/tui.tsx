import { createComponent, createElement, effect, insert, setProp } from "@opentui/solid";
import { Plugin } from "@opencode/plugin/tui";
import { For, Show, createEffect, createRoot } from "solid-js";
import { AgyRpc, type AgyBlockState } from "./rpc.js";
import {
  createQuotaSequenceGuard,
  extractBlockStateFromRpcError,
  findAgyPluginInstall,
  formatLocalInstallMessage,
  formatQuotaBadge,
  formatQuotaDialogMessage,
  formatQuotaSidebar,
  formatRpcError,
  formatUpdateAvailableMessage,
  formatUpToDateMessage,
  hasOpencodeQuotaPlugin,
  isBlockActive,
  parseBlockState,
  resolveTuiOptions,
  shouldRunAutoUpdateCheck,
  shouldShowQuotaIndicator,
  subscribeAgyRpcEvents,
  subscribeServerReconnect,
  type AgyTuiOptions,
  type PluginUpdateStatus,
  type QuotaBadgeLevel,
  type QuotaBadgeView,
  type QuotaEntryLike,
  type QuotaSidebarAlert,
  type QuotaSidebarRow,
  type QuotaSidebarView,
} from "./tui-helpers.js";

const PROVIDER_ID = "agy-client";
const QUOTA_REFRESH_MS = 5 * 60 * 1000;
const AUTO_UPDATE_DELAY_MS = 1500;

export default Plugin.define({
  id: "opencode-agy-client.tui",
  async setup(context) {
    const rpc = context.client.rpc(AgyRpc);
    const hasLocalTui =
      typeof context.options === "object" &&
      context.options !== null &&
      "tui" in context.options &&
      context.options.tui !== undefined;
    let opts: AgyTuiOptions;
    let initialBlock: AgyBlockState | undefined;
    if (hasLocalTui) {
      opts = resolveTuiOptions(context.options);
    } else {
      const serverStatus: any = await rpc.status({}).catch(() => undefined);
      opts = serverStatus?.tui ? resolveTuiOptions({ tui: serverStatus.tui }) : resolveTuiOptions(undefined);
      initialBlock = parseBlockState(serverStatus?.block);
    }
    if (!opts.enabled) return;

    let refreshingCount = 0;
    let lastRefreshedAt = 0;
    let updateStatus: PluginUpdateStatus = "idle";
    let disposed = false;
    const quotaSeq = createQuotaSequenceGuard();

    const [updatePrefs, setUpdatePrefs] = context.storage.store("agy-update-prefs", {
      initial: {
        autoCheck: true,
        lastCheckedAt: 0,
      },
    });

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

    function applyQuota(entries: readonly QuotaEntryLike[]): void {
      updateQuotaState((draft) => {
        draft.entries = Array.isArray(entries) ? entries.map((entry) => ({ ...entry })) : [];
        draft.alert = undefined;
        draft.block = undefined;
      });
    }

    function applyBlockState(block: AgyBlockState): void {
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
      const model = context.ui.model.current();
      if (model?.providerID !== PROVIDER_ID) return undefined;
      return formatQuotaBadge(quotaState.entries, model.modelID, Date.now(), {
        block: quotaState.block,
        alert: quotaState.alert,
      });
    }

    function currentSidebar(): QuotaSidebarView | undefined {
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
      const status: any = await rpc.status({}, currentRpcOptions(sessionID)).catch(() => undefined);
      const block = parseBlockState(status?.block);
      if (block) {
        applyBlockState(block);
        if (isBlockActive(block, Date.now())) return;
      }
      if (context.ui.model.current()?.providerID === PROVIDER_ID) {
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

    function showStatusDialog(title: string, message: string, size: "large" | "xlarge"): void {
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
            { bind: "return", title: "Close status", group: "Dialog", run: close },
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

        const body = createElement("scrollbox");
        scrollRef.current = body;
        const maxHeight = Math.max(8, (context.renderer?.height ?? 32) - 8);
        setProp(body, "maxHeight", maxHeight);
        setProp(body, "contentOptions", { minHeight: 0 });
        setProp(body, "scrollbarOptions", { visible: false });

        const msgEl = createElement("text");
        setProp(msgEl, "wrapMode", "word");
        effect(() => setProp(msgEl, "fg", mutedColor()));
        insert(msgEl, message);
        insert(body, msgEl);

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
        showStatusDialog(title, res.summary, verbose ? "xlarge" : "large");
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
      try {
        await context.ui.dialog.alert({
          title: "Antigravity Quota",
          message: formatQuotaDialogMessage(res.entries, res.text),
        });
      } catch (err) {
        context.ui.toast.show({
          title: "Antigravity Quota",
          message: formatRpcError(err),
          variant: "error",
        });
      }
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
        context.ui.toast.show({
          message: "Antigravity ACP session refreshed. Your OpenCode chat history is preserved; the next message will start a fresh ACP session with a handoff of recent turns (up to 64 KB).",
          variant: "success",
        });
      } catch (err) {
        context.ui.toast.show({ message: formatRpcError(err), variant: "error" });
      }
    }

    async function runCheckForUpdates(options: { readonly manual: boolean }): Promise<void> {
      if (disposed) return;
      if (updateStatus !== "idle") {
        if (options.manual) {
          context.ui.toast.show({
            title: "Antigravity Updates",
            message:
              updateStatus === "updating"
                ? "An opencode-agy-client update is already installing."
                : "An update check is already in progress.",
            variant: "info",
          });
        }
        return;
      }

      updateStatus = "checking";
      try {
        const location = currentLocation();
        const locationInput = location ? { location } : undefined;
        const listed = await context.client.plugin.list(locationInput);
        if (disposed) return;

        const install = findAgyPluginInstall(listed);
        if (install.kind !== "package") {
          if (options.manual) {
            context.ui.toast.show({
              title: "Antigravity Updates",
              message:
                install.kind === "local"
                  ? formatLocalInstallMessage(install.path)
                  : "opencode-agy-client is not loaded as an npm package.",
              variant: "info",
            });
          }
          return;
        }

        const checked = await context.client.plugin.check({
          ...(location ? { location } : {}),
          target: install.target,
        });
        if (disposed) return;

        await setUpdatePrefs((draft) => {
          draft.lastCheckedAt = Date.now();
        }).catch(() => undefined);
        if (disposed) return;

        const checkedInstall = findAgyPluginInstall(checked);
        const resolvedInstall = checkedInstall.kind === "package" ? checkedInstall : install;

        if (resolvedInstall.outdated) {
          if (!options.manual) {
            context.ui.toast.show({
              title: "Antigravity Update Available",
              message: `${formatUpdateAvailableMessage(resolvedInstall.version)} Run "Antigravity: Check for updates" to install.`,
              variant: "info",
              duration: 8000,
            });
            return;
          }

          const confirmed = await context.ui.dialog.confirm({
            title: "Antigravity Update Available",
            message: `${formatUpdateAvailableMessage(resolvedInstall.version)}\n\nInstall the update now? OpenCode will download the update and reload the plugin.`,
            label: {
              confirm: "Install update",
              cancel: "Later",
            },
          });
          if (disposed || confirmed !== true) return;

          updateStatus = "updating";
          context.ui.toast.show({
            title: "Antigravity Update",
            message: "Updating opencode-agy-client...",
            variant: "info",
          });

          await context.client.plugin.update({
            ...(location ? { location } : {}),
            targets: [resolvedInstall.target],
          });
          if (disposed) return;

          context.ui.toast.show({
            title: "Antigravity Update",
            message: "opencode-agy-client updated. Reopen TUI windows if needed for TUI changes.",
            variant: "success",
          });
          return;
        }

        if (options.manual) {
          context.ui.toast.show({
            title: "Antigravity Updates",
            message: formatUpToDateMessage(resolvedInstall.version),
            variant: "info",
          });
        }
      } catch (err) {
        if (options.manual && !disposed) {
          context.ui.toast.show({
            title: "Antigravity Updates",
            message: formatRpcError(err),
            variant: "error",
          });
        }
      } finally {
        updateStatus = "idle";
      }
    }

    async function toggleAutoUpdateCheck(): Promise<void> {
      const next = !updatePrefs.autoCheck;
      await setUpdatePrefs((draft) => {
        draft.autoCheck = next;
      });
      if (disposed) return;
      context.ui.toast.show({
        title: "Antigravity Updates",
        message: next
          ? "Automatic update checks enabled (checks every 24h)."
          : "Automatic update checks disabled.",
        variant: "info",
      });
    }

    if (opts.commands) {
      context.keymap.layer(() => ({
        mode: "global",
        commands: [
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
            title: updatePrefs.autoCheck
              ? "Antigravity: Automatic update checks (On)"
              : "Antigravity: Automatic update checks (Off)",
            group: "Antigravity",
            palette: true,
            run: () => toggleAutoUpdateCheck(),
          },
        ],
      }));
    }

    let quotaPluginActive = false;
    if (opts.quotaIndicator !== false) {
      const location = context.location ?? context.data.location.default();
      const listed = await context.client.plugin.list({ location }).catch(() => undefined);
      quotaPluginActive = hasOpencodeQuotaPlugin(listed);
    }
    const showIndicator = shouldShowQuotaIndicator(opts.quotaIndicator, quotaPluginActive);
    const showSidebar = opts.sidebar;

    const cleanups: Array<() => void> = [
      () => {
        disposed = true;
      },
      () => quotaSeq.invalidate(),
    ];

    if (shouldRunAutoUpdateCheck(updatePrefs, Date.now())) {
      const autoUpdateTimer = setTimeout(() => {
        if (!disposed && shouldRunAutoUpdateCheck(updatePrefs, Date.now())) {
          void runCheckForUpdates({ manual: false });
        }
      }, AUTO_UPDATE_DELAY_MS);
      autoUpdateTimer.unref?.();
      cleanups.push(() => clearTimeout(autoUpdateTimer));
    }

    if (showIndicator) {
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
              if (quotaPluginActive) {
                setProp(wrapper, "flexShrink", 0);
                setProp(wrapper, "paddingLeft", 2);
              } else {
                setProp(wrapper, "flexGrow", 1);
                setProp(wrapper, "justifyContent", "flex-end");
              }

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
    }

    if (showSidebar) {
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
    }

    if (showIndicator || showSidebar) {
      cleanups.push(
        subscribeAgyRpcEvents(context.data, {
          onQuotaUpdated: (payload) => {
            quotaSeq.next();
            lastRefreshedAt = payload.updatedAt;
            applyQuota(payload.entries);
          },
          onStateChanged: (block) => {
            const wasBlocked = isBlockActive(quotaState.block, Date.now());
            applyBlockState(block);
            if (block.kind === "none" && wasBlocked) {
              lastRefreshedAt = 0;
              if (context.ui.model.current()?.providerID === PROVIDER_ID) {
                void refreshQuota({ force: true });
              }
            }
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
        if (context.ui.model.current()?.providerID === PROVIDER_ID && !isQuotaPollingPaused()) {
          void refreshQuota();
        }
      }, QUOTA_REFRESH_MS);
      timer.unref?.();
      cleanups.push(() => clearInterval(timer));
    }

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

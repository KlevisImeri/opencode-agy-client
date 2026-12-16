import { describe, expect, mock, test } from "bun:test";
import { AGY_RPC_EVENT_TYPES } from "../src/rpc-events.js";
import { AGY_COMMAND_DESCRIPTORS, SESSION_RESET_TOAST_MESSAGE } from "../src/tui-helpers.js";

const coreState = { calls: [] as Array<{ styles: Record<string, unknown>; scene: unknown }>, styles: [] as Array<{ destroyCount: number; destroy: () => void }> };
mock.module("@opentui/core", () => ({
  SyntaxStyle: {
    fromStyles(styles: Record<string, unknown>, scene: unknown) {
      const style = { destroyCount: 0, destroy() { style.destroyCount += 1; } };
      coreState.calls.push({ styles, scene });
      coreState.styles.push(style);
      return style;
    },
  },
}));
const solidState = { dimsCalls: 0, height: 40 };
mock.module("@opentui/solid", () => ({
  useTerminalDimensions: () => { solidState.dimsCalls += 1; return () => ({ width: 80, height: solidState.height }); },
}));
mock.module("solid-js", () => ({
  Show: () => null, For: () => null, createComponent: () => null, createContext: () => ({}), useContext: () => undefined,
  createSignal: <T,>(initial: T) => {
    let value = initial;
    return [() => value, (next: T | ((v: T) => T)) => { value = typeof next === "function" ? (next as (v: T) => T)(value) : next; }];
  },
  createEffect: (fn: () => void) => { fn(); },
  createRoot: (fn: (dispose: () => void) => unknown) => fn(() => {}),
}));
const jsx = (type: unknown, props: Record<string, unknown> | null) => ({ type, props: props ?? {} });
const jsxRuntime = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: "Fragment" };
mock.module("@opentui/solid/jsx-runtime", () => jsxRuntime);
mock.module("@opentui/solid/jsx-dev-runtime", () => jsxRuntime);
const { default: plugin } = await import("../src/tui.tsx");

const baseStatus = { summary: "ok", tui: { enabled: true, commands: true, quotaIndicator: false, sidebar: true } };
const baseSettings = { effective: { tui: { quotaIndicator: false, sidebar: true, commands: true }, updates: { autoCheck: false } }, overrides: {}, availableMcpServers: [], updatedAt: 1 };

function findAll(node: any, type: string): any[] {
  if (!node || typeof node !== "object") return [];
  const children = node.props?.children;
  return [...(node.type === type ? [node] : []), ...(Array.isArray(children) ? children : [children]).flatMap((child: any) => findAll(child, type))];
}

function createHarness(router: any = { type: "home" }) {
  const slots: any[] = [], layers: any[] = [], toasts: any[] = [], dialogShows: Array<() => any> = [], dialogSets: any[] = [];
  const handlers = new Map<string, Array<(event: any) => void>>();
  let idleCalls = 0;
  const rpc: Record<string, (...args: any[]) => Promise<any>> = {
    status: async () => baseStatus, getSettings: async () => baseSettings, quota: async () => ({ text: "", entries: [] }),
    reset: async (input: any) => ({ reset: true, sessionID: input?.sessionID }), updateSettings: async () => baseSettings, resetSettings: async () => baseSettings,
  };
  const nativeScene = { scene: true };
  const context: any = {
    theme: {
      text: { base: "#fff", muted: "#888", feedback: { error: { base: "#f00" }, warning: { base: "#ff0" } }, action: { primary: { focused: "#fff" } } },
      markdown: { heading: "#0ff", code: "#0f0", blockQuote: "#00f" }, background: { action: { primary: { focused: "#333" } } },
    },
    renderer: { nativeScene, height: 12, idle: () => { idleCalls += 1; return Promise.resolve(); } },
    client: { rpc: () => rpc, plugin: { list: async () => ({ data: [] }), check: async () => ({}), update: async () => ({}) } },
    data: {
      on: (type: string, handler: (event: any) => void) => { handlers.set(type, [...(handlers.get(type) ?? []), handler]); return () => {}; },
      location: { default: () => ({ directory: "/work" }) }, session: { get: () => undefined }, listen: () => () => {},
    },
    ui: {
      slot: (claim: any) => { slots.push(claim); return () => {}; },
      dialog: { show: (render: () => any) => { dialogShows.push(render); }, set: (opts: any) => { dialogSets.push(opts); }, clear: () => {} },
      toast: { show: (opts: any) => { toasts.push(opts); } }, model: { current: () => undefined }, router: { current: () => router },
    },
    keymap: { layer: (factory: () => any) => { layers.push(factory()); } },
    storage: {
      store: (_key: string, { initial }: any) => { const state = { ...initial }; return [state, async (mutate: (d: any) => void) => { mutate(state); }]; },
      memory: (_key: string, { initial }: any) => [initial, (mutate: (d: any) => void) => { mutate(initial); }],
    },
  };
  return { context, rpc, slots, layers, toasts, dialogShows, dialogSets, handlers, nativeScene, getIdleCalls: () => idleCalls };
}

describe("src/tui.tsx", () => {
  test("setup registers slots, global commands with runs, and creates markdown syntax style", async () => {
    coreState.calls = []; coreState.styles = [];
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    try {
      expect(h.slots.map((claim) => claim.append).sort()).toEqual(["prompt.footer", "sidebar.content"]);
      const globalLayer = h.layers.find((layer) => layer.mode === "global");
      expect(globalLayer).toBeDefined();
      for (const id of ["agy-client.settings", ...AGY_COMMAND_DESCRIPTORS.map((d) => `agy-client.${d.id}`)]) {
        const command = globalLayer.commands.find((c: any) => c.id === id);
        expect(command).toBeDefined();
        expect(typeof command.run).toBe("function");
      }
      expect(coreState.calls).toHaveLength(1);
      expect(coreState.calls[0]?.scene).toBe(h.nativeScene);
      expect(coreState.calls[0]?.styles["markup.heading"]).toEqual({ bold: true });
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("cleanup idles renderer and destroys style, suppressing an in-flight status RPC", async () => {
    coreState.calls = []; coreState.styles = [];
    const h = createHarness();
    const cleanup = await plugin.setup(h.context);
    const statusCommand = h.layers.find((layer) => layer.mode === "global").commands.find((c: any) => c.id === "agy-client.status");
    let resolveStatus!: (value: any) => void;
    h.rpc.status = () => new Promise((resolve) => { resolveStatus = resolve; });
    const run = statusCommand.run();
    cleanup();
    resolveStatus({ summary: "late", markdown: "# late" });
    await run;
    await Promise.resolve(); await Promise.resolve();
    expect(h.getIdleCalls()).toBe(1);
    expect(coreState.styles[0]?.destroyCount).toBe(1);
    expect(h.dialogShows).toHaveLength(0);
    expect(h.toasts).toHaveLength(0);
  });

  test("status renders markdown with terminal-height maxHeight; refresh and session_reset toasts carry sessionID", async () => {
    coreState.calls = []; coreState.styles = []; solidState.dimsCalls = 0;
    const h = createHarness({ type: "session", sessionID: "sess-1" });
    const cleanup = await plugin.setup(h.context);
    try {
      h.rpc.status = async () => ({ ...baseStatus, markdown: "## Status\nBody" });
      const commands = new Map(h.layers.find((layer) => layer.mode === "global").commands.map((c: any) => [c.id, c]));
      await commands.get("agy-client.status").run();
      expect(h.dialogShows).toHaveLength(1);
      expect(h.dialogSets.at(-1)).toMatchObject({ size: "large", centered: true });
      const tree = h.dialogShows[0]!();
      expect(solidState.dimsCalls).toBe(1);
      expect(findAll(tree, "markdown")).toHaveLength(1);
      expect(findAll(tree, "markdown")[0].props.content).toBe("## Status\nBody");
      expect(findAll(tree, "scrollbox")[0]?.props.maxHeight).toBe(32);
      await commands.get("agy-client.refresh").run();
      expect(h.toasts.at(-1)).toMatchObject({ variant: "success", sessionID: "sess-1" });
      h.handlers.get(AGY_RPC_EVENT_TYPES.sessionReset)?.[0]?.({ data: { sessionID: "sess-1" } });
      expect(h.toasts.at(-1)).toMatchObject({ title: "Antigravity", message: SESSION_RESET_TOAST_MESSAGE, variant: "info", sessionID: "sess-1" });
    } finally { cleanup(); await Promise.resolve(); }
  });

  test("setup failure after style creation destroys the style", async () => {
    coreState.calls = []; coreState.styles = [];
    const h = createHarness();
    h.context.ui.slot = () => { throw new Error("slot boom"); };
    await expect(plugin.setup(h.context)).rejects.toThrow("slot boom");
    await Promise.resolve(); await Promise.resolve();
    expect(coreState.calls).toHaveLength(1);
    expect(coreState.styles[0]?.destroyCount).toBe(1);
  });
});

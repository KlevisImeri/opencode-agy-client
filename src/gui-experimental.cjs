var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};

// src/gui.ts
var exports_gui = {};
__export(exports_gui, {
  default: () => gui_default
});
module.exports = __toCommonJS(exports_gui);
var import_gui = require("@opencode/plugin/gui");
var import_effect = require("effect");
var import_solid_js = require("solid-js");

// src/rpc.ts
var import_rpc = require("@opencode/plugin/rpc");

// src/rpc-events.ts
var AGY_RPC_ID = "agy-client";
var QUOTA_BRIDGE_TOKEN_MIN_LENGTH = 32;
var AGY_RPC_EVENT_TYPES = {
  quotaUpdated: `rpc.${AGY_RPC_ID}.quota_updated`,
  stateChanged: `rpc.${AGY_RPC_ID}.state_changed`,
  sessionReset: `rpc.${AGY_RPC_ID}.session_reset`,
  settingsChanged: `rpc.${AGY_RPC_ID}.settings_changed`
};

// src/rpc.ts
var str = { type: "string" };
var num = { type: "number" };
var bool = { type: "boolean" };
var strArr = { type: "array", items: str };
var enu = (values) => ({ type: "string", enum: values });
var obj = (properties, required) => required ? { type: "object", properties, required, additionalProperties: false } : { type: "object", properties, additionalProperties: false };
var QUOTA_ENTRY_SCHEMA = obj({ name: str, percentRemaining: num, label: str, resetTimeIso: str }, ["name", "percentRemaining", "label"]);
var BLOCK_KIND_SCHEMA = enu(["cooldown", "tos_disabled", "none"]);
var BLOCK_STATE_SCHEMA = obj({ kind: BLOCK_KIND_SCHEMA, untilMs: num, message: str }, ["kind"]);
var QUOTA_INDICATOR_SCHEMA = { anyOf: [bool, enu(["auto"])] };
var QUOTA_BRIDGE_PORT_SCHEMA = { type: "number", minimum: 0, maximum: 65535 };
var AUTH_METHOD_SCHEMA = enu(["", "oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);
var SETTINGS_SECTION_SCHEMA = enu([
  "tui",
  "gui",
  "updates",
  "codeMode",
  "skills",
  "worktrees",
  "quotaBridge",
  "authMethod",
  "mcpForward"
]);
var TUI_PROPS = { quotaIndicator: QUOTA_INDICATOR_SCHEMA, sidebar: bool, commands: bool };
var GUI_PROPS = { quotaPill: bool, commands: bool };
var UPDATES_PROPS = { autoCheck: bool };
var CODE_MODE_PROPS = { enabled: bool, mcpAllow: strArr, mcpDeny: strArr };
var QUOTA_BRIDGE_BASE_PROPS = { enabled: bool, port: QUOTA_BRIDGE_PORT_SCHEMA };
var MCP_FORWARD_PROPS = { enabled: bool, allow: strArr, deny: strArr };
var EFFECTIVE_SETTINGS_SCHEMA = obj({
  tui: obj(TUI_PROPS, ["quotaIndicator", "sidebar", "commands"]),
  gui: obj(GUI_PROPS, ["quotaPill", "commands"]),
  updates: obj(UPDATES_PROPS, ["autoCheck"]),
  codeMode: obj(CODE_MODE_PROPS, ["enabled", "mcpAllow", "mcpDeny"]),
  skills: bool,
  worktrees: bool,
  quotaBridge: obj(QUOTA_BRIDGE_BASE_PROPS, ["enabled", "port"]),
  authMethod: AUTH_METHOD_SCHEMA,
  mcpForward: obj(MCP_FORWARD_PROPS, ["enabled", "allow", "deny"])
}, ["tui", "gui", "updates", "codeMode", "skills", "worktrees", "quotaBridge", "authMethod", "mcpForward"]);
var SETTINGS_OVERRIDES_SCHEMA = obj({
  tui: obj(TUI_PROPS),
  gui: obj(GUI_PROPS),
  updates: obj(UPDATES_PROPS),
  codeMode: obj(CODE_MODE_PROPS),
  skills: bool,
  worktrees: bool,
  quotaBridge: obj({ ...QUOTA_BRIDGE_BASE_PROPS, hasTokenOverride: bool }),
  authMethod: AUTH_METHOD_SCHEMA,
  mcpForward: obj(MCP_FORWARD_PROPS)
});
var UPDATE_SETTINGS_INPUT_SCHEMA = obj({
  tui: obj(TUI_PROPS),
  gui: obj(GUI_PROPS),
  updates: obj(UPDATES_PROPS),
  codeMode: obj(CODE_MODE_PROPS),
  skills: bool,
  worktrees: bool,
  quotaBridge: obj({
    enabled: bool,
    port: { anyOf: [QUOTA_BRIDGE_PORT_SCHEMA, { type: "null" }] },
    token: { anyOf: [str, { type: "null" }] }
  }),
  authMethod: AUTH_METHOD_SCHEMA,
  mcpForward: obj(MCP_FORWARD_PROPS)
});
var SETTINGS_SNAPSHOT_PROPERTIES = {
  effective: EFFECTIVE_SETTINGS_SCHEMA,
  overrides: SETTINGS_OVERRIDES_SCHEMA,
  quotaBridgeToken: obj({ configured: bool, source: enu(["env", "storage", "none"]), readOnly: bool, masked: str }, [
    "configured",
    "source",
    "readOnly"
  ]),
  quotaBridgePort: obj({ port: QUOTA_BRIDGE_PORT_SCHEMA, source: enu(["env", "storage", "default"]), readOnly: bool }, [
    "port",
    "source",
    "readOnly"
  ]),
  legacyOptionsNotice: str,
  availableMcpServers: {
    type: "array",
    items: obj({
      name: str,
      type: enu(["local", "remote", "unknown"]),
      status: enu(["connected", "pending", "disabled", "failed", "needs_auth", "unknown"]),
      disabled: bool,
      codemode: bool,
      codeModeEligible: bool,
      forwardEligible: bool
    }, ["name", "type", "status", "codeModeEligible", "forwardEligible"])
  },
  updatedAt: num
};
var SETTINGS_SNAPSHOT_REQUIRED = [
  "effective",
  "overrides",
  "quotaBridgeToken",
  "quotaBridgePort",
  "availableMcpServers",
  "updatedAt"
];
var SETTINGS_SNAPSHOT_SCHEMA = obj(SETTINGS_SNAPSHOT_PROPERTIES, SETTINGS_SNAPSHOT_REQUIRED);
var SETTINGS_MUTATION_RESULT_SCHEMA = obj({ ...SETTINGS_SNAPSHOT_PROPERTIES, requiresRefresh: bool, changedKeys: strArr }, [...SETTINGS_SNAPSHOT_REQUIRED, "requiresRefresh", "changedKeys"]);
var SETTINGS_ERROR_SCHEMA = obj({
  message: str,
  code: enu([
    "token_env_locked",
    "invalid_token",
    "port_env_locked",
    "invalid_port",
    "invalid_auth_method",
    "invalid_input",
    "storage_failed"
  ])
}, ["message"]);
var AgyRpc = import_rpc.Rpc.define({
  id: AGY_RPC_ID,
  methods: {
    status: {
      input: obj({ sessionID: str, verbose: bool }),
      output: obj({
        summary: str,
        markdown: str,
        agyVersion: str,
        modelCount: num,
        activeSessionCount: num,
        apiKeyAuth: bool,
        tui: obj({ enabled: bool, commands: bool, quotaIndicator: QUOTA_INDICATOR_SCHEMA, sidebar: bool }, [
          "enabled",
          "commands",
          "quotaIndicator"
        ]),
        block: BLOCK_STATE_SCHEMA
      }, ["summary", "modelCount", "activeSessionCount", "apiKeyAuth"])
    },
    quota: {
      input: obj({}),
      output: obj({ text: str, entries: { type: "array", items: QUOTA_ENTRY_SCHEMA } }, ["text", "entries"]),
      errors: {
        quota_failed: obj({ message: str, kind: BLOCK_KIND_SCHEMA, untilMs: num }, ["message"])
      }
    },
    reset: {
      input: obj({ sessionID: str }, ["sessionID"]),
      output: obj({ reset: bool, sessionID: str }, ["reset", "sessionID"])
    },
    getSettings: { input: obj({}), output: SETTINGS_SNAPSHOT_SCHEMA },
    updateSettings: {
      input: UPDATE_SETTINGS_INPUT_SCHEMA,
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: { settings_error: SETTINGS_ERROR_SCHEMA }
    },
    resetSettings: {
      input: obj({ sections: { type: "array", items: SETTINGS_SECTION_SCHEMA }, keys: strArr }),
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: { settings_error: SETTINGS_ERROR_SCHEMA }
    }
  },
  events: {
    quota_updated: {
      schema: obj({ count: num, text: str, entries: { type: "array", items: QUOTA_ENTRY_SCHEMA }, updatedAt: num }, ["count", "text", "entries", "updatedAt"])
    },
    state_changed: { schema: BLOCK_STATE_SCHEMA },
    session_reset: { schema: obj({ sessionID: str }, ["sessionID"]) },
    settings_changed: { schema: SETTINGS_MUTATION_RESULT_SCHEMA }
  }
});

// src/tui-helpers.ts
var TOS_DISABLED_PATTERN = /terms of service|account disabled|\btos\b|violation/i;
var COOLDOWN_PAUSE_PATTERN = /cooldown|paused|rate.?limit|429|resource_exhausted/i;
var isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
var normalizeSingleLine = (text) => text.split(/\r?\n/).map((p) => p.trim()).filter(Boolean).join(" ");
var optStr = (v) => typeof v === "string" && v.trim() ? v.trim() : undefined;
var strArr2 = (v) => Array.isArray(v) ? v : [];
var unwrapData = (raw, markerKey) => {
  if (!isRecord(raw))
    return;
  return raw[markerKey] === undefined && isRecord(raw.data) ? raw.data : raw;
};
var isBlockKind = (v) => v === "cooldown" || v === "tos_disabled" || v === "none";
function classifyAlertText(raw) {
  if (TOS_DISABLED_PATTERN.test(raw))
    return "tos_disabled";
  if (COOLDOWN_PAUSE_PATTERN.test(raw))
    return "cooldown";
  return "other";
}
function parseQuotaEntries(raw) {
  if (!Array.isArray(raw))
    return [];
  return raw.filter((item) => isRecord(item) && typeof item.name === "string" && typeof item.label === "string" && typeof item.percentRemaining === "number");
}
function parseStatusResponse(raw) {
  const rec = isRecord(raw) ? raw : {};
  const summary = optStr(rec.summary) ?? "";
  const markdown = typeof rec.markdown === "string" && rec.markdown.trim() ? rec.markdown : undefined;
  const block = parseBlockState(rec.block);
  return {
    summary: summary || "No Antigravity status summary returned.",
    ...markdown !== undefined ? { markdown } : {},
    ...block !== undefined ? { block } : {}
  };
}
function parseQuotaResponse(raw) {
  const rec = isRecord(raw) ? raw : {};
  return { text: typeof rec.text === "string" ? rec.text : "", entries: parseQuotaEntries(rec.entries) };
}
function parseQuotaUpdatedEventData(raw, nowMs = Date.now()) {
  if (!isRecord(raw))
    return;
  const payload = isRecord(raw.data) ? raw.data : raw;
  if (!Array.isArray(payload.entries))
    return;
  const updatedAt = typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) && payload.updatedAt > 0 ? payload.updatedAt : nowMs;
  return {
    entries: parseQuotaEntries(payload.entries),
    text: typeof payload.text === "string" ? payload.text : "",
    updatedAt
  };
}
function parseBlockState(raw) {
  if (!isRecord(raw))
    return;
  const payload = !isBlockKind(raw.kind) && isRecord(raw.data) ? raw.data : raw;
  if (!isBlockKind(payload.kind))
    return;
  const message = optStr(payload.message);
  return {
    kind: payload.kind,
    ...typeof payload.untilMs === "number" ? { untilMs: payload.untilMs } : {},
    ...message !== undefined ? { message: normalizeSingleLine(message) } : {}
  };
}
function isBlockActive(block, nowMs = Date.now()) {
  if (!block || block.kind === "none")
    return false;
  if (block.kind === "tos_disabled")
    return true;
  return typeof block.untilMs === "number" && Number.isFinite(block.untilMs) ? nowMs < block.untilMs : true;
}
function formatBlockTransitionNotice(previous, next, nowMs = Date.now()) {
  const wasBlocked = isBlockActive(previous, nowMs);
  const blocked = isBlockActive(next, nowMs);
  if (wasBlocked === blocked)
    return;
  return blocked ? {
    transition: "blocked",
    title: "Antigravity paused",
    message: next?.kind === "tos_disabled" ? "Antigravity access is disabled on this account for a Terms of Service violation." : "Antigravity quota is paused for a cooldown."
  } : { transition: "unblocked", title: "Antigravity resumed", message: "Antigravity quota requests are running again." };
}
var NO_BLOCK_STATE = { kind: "none" };
function nextBlockAlertState(previous, event, nowMs = Date.now()) {
  const previousBlock = previous?.block;
  const wasBlocked = isBlockActive(previousBlock, nowMs);
  let block = NO_BLOCK_STATE;
  let alert = "";
  let notice;
  if (event.kind === "state_changed") {
    block = event.block;
    alert = block.kind === "none" ? "" : block.message ?? "";
    notice = formatBlockTransitionNotice(previousBlock, block, nowMs);
  } else if (event.kind === "session_reset" && previousBlock?.kind === "tos_disabled") {
    block = previousBlock;
    alert = previous?.alert ?? block.message ?? "";
  }
  const blocked = isBlockActive(block, nowMs);
  return { block, alert, wasBlocked, isBlocked: blocked, resumed: wasBlocked && !blocked, ...notice ? { notice } : {} };
}
var SESSION_RESET_TOAST_MESSAGE = "ACP session reset.";
function parseSessionResetEvent(raw) {
  if (!isRecord(raw))
    return;
  const payload = isRecord(raw.data) ? raw.data : raw;
  const sessionID = optStr(payload.sessionID);
  const directory = optStr(payload.directory);
  return { ...sessionID !== undefined ? { sessionID } : {}, ...directory !== undefined ? { directory } : {} };
}
function extractBlockStateFromRpcError(err) {
  const message = formatRpcError(err);
  if (isRecord(err) && isRecord(err.data) && isBlockKind(err.data.kind) && err.data.kind !== "none") {
    const u = err.data.untilMs;
    return {
      kind: err.data.kind,
      ...typeof u === "number" && Number.isFinite(u) && u > 0 ? { untilMs: u } : {},
      message
    };
  }
  const severity = classifyAlertText(message);
  return severity === "other" ? { kind: "none", message } : { kind: severity, message };
}
function formatDurationMinutes(totalMinutes, sep = "") {
  if (totalMinutes >= 1440)
    return `${Math.floor(totalMinutes / 1440)}d${sep}${Math.floor(totalMinutes % 1440 / 60)}h`;
  if (totalMinutes >= 60)
    return `${Math.floor(totalMinutes / 60)}h${sep}${totalMinutes % 60}m`;
  return `${totalMinutes}m`;
}
function formatCompactCooldown(untilMs, nowMs = Date.now()) {
  if (typeof untilMs !== "number" || !Number.isFinite(untilMs) || untilMs <= nowMs)
    return "";
  const sec = Math.ceil((untilMs - nowMs) / 1000);
  return sec < 60 ? ` · ${sec}s` : ` · ${formatDurationMinutes(Math.ceil(sec / 60))}`;
}
function isPluginEntry(v) {
  if (!isRecord(v) || !isRecord(v.source))
    return false;
  const s = v.source;
  return s.type === "builtin" || s.type === "sdk" || s.type === "package" && typeof s.target === "string" || s.type === "local" && typeof s.path === "string";
}
function extractPluginList(plugins) {
  let cur = plugins;
  for (let i = 0;i < 3; i += 1) {
    if (Array.isArray(cur))
      return cur.filter(isPluginEntry);
    if (!isRecord(cur))
      return [];
    if (Array.isArray(cur.data))
      return cur.data.filter(isPluginEntry);
    cur = cur.data;
  }
  return [];
}
function formatBadgeReset(entry, roundedPct, nowMs) {
  if (roundedPct >= 100)
    return "";
  const iso = optStr(entry.resetTimeIso);
  const resetMs = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(resetMs))
    return "";
  const diffMin = Math.floor((resetMs - nowMs) / 60000);
  return diffMin <= 0 ? " · now" : ` · ${formatDurationMinutes(diffMin)}`;
}
function selectModelEntries(entries, modelID) {
  const id = (modelID ?? "").toLowerCase();
  const re = id.includes("claude") || id.includes("gpt") ? /claude|gpt/i : id.includes("gemini") || id.includes("orchestrator") ? /gemini/i : undefined;
  if (!re)
    return entries;
  const filtered = entries.filter((e) => re.test(`${e.label ?? ""} ${e.name ?? ""}`));
  return filtered.length > 0 ? filtered : entries;
}
var quotaLevel = (pct) => pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
function buildBarCells(pct, cells) {
  const n = Math.max(0, Math.min(cells, Math.round(pct / 100 * cells)));
  return { filled: "█".repeat(n), empty: "░".repeat(cells - n) };
}
function normalizeQuotaEntries(entries) {
  if (!Array.isArray(entries))
    return [];
  const out = [];
  for (let index = 0;index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining))
      continue;
    const remaining = Math.min(100, Math.max(0, entry.percentRemaining));
    const label = (entry.label || entry.name || "Quota").trim() || "Quota";
    out.push({ index, key: `${entry.name || label}#${index}`, label, pct: Math.round(remaining), remaining, entry });
  }
  return out;
}
function resolveActiveBlockForBadge(alertInput, nowMs = Date.now()) {
  if (!alertInput)
    return;
  const block = alertInput.block;
  if (block) {
    if (block.kind === "tos_disabled")
      return { kind: "tos_disabled" };
    if (block.kind === "cooldown") {
      return isBlockActive(block, nowMs) ? { kind: "cooldown", ...block.untilMs !== undefined ? { untilMs: block.untilMs } : {} } : undefined;
    }
  }
  const raw = typeof alertInput.alert === "string" ? normalizeSingleLine(alertInput.alert) : "";
  const severity = raw ? classifyAlertText(raw) : "other";
  return severity === "other" ? undefined : { kind: severity };
}
function formatQuotaBadge(entries, modelID, nowMs = Date.now(), alertInput) {
  const active = resolveActiveBlockForBadge(alertInput, nowMs);
  if (active?.kind === "tos_disabled") {
    return { prefix: "AGY", filled: "", empty: "", pctText: " disabled", resetText: "", level: "low" };
  }
  if (active?.kind === "cooldown") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " paused",
      resetText: formatCompactCooldown(active.untilMs, nowMs),
      level: "warn"
    };
  }
  let lowest;
  for (const item of normalizeQuotaEntries(selectModelEntries(Array.isArray(entries) ? entries : [], modelID))) {
    if (!lowest || item.remaining < lowest.remaining)
      lowest = item;
  }
  if (!lowest)
    return;
  return {
    prefix: "AGY ",
    ...buildBarCells(lowest.pct, 5),
    pctText: ` ${lowest.pct}%`,
    resetText: formatBadgeReset(lowest.entry, lowest.pct, nowMs),
    level: quotaLevel(lowest.pct)
  };
}
function formatResetCell(entry, roundedPct, nowMs, prefix = "resets in") {
  const iso = optStr(entry.resetTimeIso);
  if (iso) {
    const resetMs = Date.parse(iso);
    if (!Number.isFinite(resetMs))
      return iso;
    const diffMin = Math.floor((resetMs - nowMs) / 60000);
    return diffMin <= 0 ? "resetting" : `${prefix} ${formatDurationMinutes(diffMin, " ")}`;
  }
  return roundedPct >= 100 ? "full" : "";
}
function formatQuotaDialogMessage(entries, fallbackText, nowMs = Date.now()) {
  const rows = normalizeQuotaEntries(entries).map((item) => {
    const { filled, empty } = buildBarCells(item.pct, 10);
    return { label: item.label, bar: `${filled}${empty}`, pct: `${item.pct}%`, reset: formatResetCell(item.entry, item.pct, nowMs) };
  });
  if (rows.length === 0)
    return fallbackText?.trim() || "No Antigravity quota data available.";
  const width = Math.max(...rows.map((r) => r.label.length));
  return rows.map((r) => `${r.label.padEnd(width)}  ${r.bar}  ${r.pct.padStart(4)}${r.reset ? `  ${r.reset}` : ""}`).join(`
`);
}
var truncateAlert = (line) => line.length > 160 ? `${line.slice(0, 159).trimEnd()}…` : line;
function formatSidebarAlert(rawAlert, block, nowMs = Date.now()) {
  if (block?.kind === "tos_disabled") {
    const line = normalizeSingleLine(block.message ?? rawAlert ?? "Antigravity access is disabled on this account for a Terms of Service violation.");
    return line ? { level: "low", text: truncateAlert(line) } : undefined;
  }
  if (block?.kind === "cooldown") {
    if (!isBlockActive(block, nowMs))
      return;
    const line = normalizeSingleLine(block.message ?? rawAlert ?? "Antigravity cooldown active.");
    return line ? { level: "warn", text: truncateAlert(line) } : undefined;
  }
  if (typeof rawAlert !== "string")
    return;
  const line = normalizeSingleLine(rawAlert);
  if (!line)
    return;
  return { level: classifyAlertText(line) === "cooldown" ? "warn" : "low", text: truncateAlert(line) };
}
function formatRpcError(err) {
  let msg = "";
  if (err instanceof Error && err.message.trim())
    msg = err.message;
  else if (typeof err === "string")
    msg = err;
  else if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim())
      msg = err.message;
    else if (isRecord(err.data) && typeof err.data.message === "string")
      msg = err.data.message;
  }
  return normalizeSingleLine(msg) || "Antigravity request failed.";
}
function createQuotaSequenceGuard() {
  let seq = 0;
  return {
    next: () => ++seq,
    isLatest: (candidate) => candidate > 0 && candidate === seq,
    invalidate: () => {
      seq += 1;
    },
    current: () => seq
  };
}
function subscribeServerReconnect(data, onReconnect) {
  if (!data)
    return () => {};
  let active = true;
  const dispose = data.on("server.connected", () => {
    if (active)
      onReconnect();
  });
  return () => {
    if (!active)
      return;
    active = false;
    if (typeof dispose === "function")
      dispose();
  };
}
var RPC_EVENT_BINDINGS = [
  { type: AGY_RPC_EVENT_TYPES.quotaUpdated, key: "onQuotaUpdated", parse: (r) => parseQuotaUpdatedEventData(r) },
  { type: AGY_RPC_EVENT_TYPES.stateChanged, key: "onStateChanged", parse: (r) => parseBlockState(r) },
  { type: AGY_RPC_EVENT_TYPES.sessionReset, key: "onSessionReset", parse: (r) => parseSessionResetEvent(r) },
  { type: AGY_RPC_EVENT_TYPES.settingsChanged, key: "onSettingsChanged", parse: (r) => parseSettingsChangedEvent(r) }
];
function subscribeAgyRpcEvents(data, handlers) {
  if (!data)
    return () => {};
  let active = true;
  const cleanups = [];
  for (const b of RPC_EVENT_BINDINGS) {
    const handler = handlers[b.key];
    if (!handler)
      continue;
    const dispose = data.on(b.type, (evt) => {
      if (!active)
        return;
      const payload = b.parse(evt);
      if (payload !== undefined)
        handler(payload);
    });
    if (typeof dispose === "function")
      cleanups.push(dispose);
  }
  return () => {
    if (!active)
      return;
    active = false;
    for (const c of cleanups) {
      try {
        c();
      } catch {}
    }
  };
}
var AGY_PLUGIN_ID = "opencode-agy-client";
var UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
var QUOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
var AUTO_UPDATE_DELAY_MS = 1500;
function findAgyPluginInstall(plugins) {
  for (const item of extractPluginList(plugins)) {
    const s = item.source;
    const matches = item.id === AGY_PLUGIN_ID || s.type === "package" && /^opencode-agy-client(?:@|$)/i.test(s.target.trim()) || s.type === "local" && /(?:^|[\\/])opencode-agy-client$/i.test(s.path.trim().replace(/[\\/]+$/, ""));
    if (!matches)
      continue;
    if (s.type === "package" && s.target.trim()) {
      const version = optStr(s.version);
      return {
        kind: "package",
        target: s.target.trim(),
        ...version ? { version } : {},
        outdated: s.outdated === true,
        updating: s.updating === true
      };
    }
    if (s.type === "local") {
      const p = optStr(s.path);
      return { kind: "local", ...p ? { path: p } : {} };
    }
    return { kind: "other", sourceType: s.type };
  }
  return { kind: "not_found" };
}
function shouldRunAutoUpdateCheck(prefs, nowMs = Date.now(), intervalMs = UPDATE_CHECK_INTERVAL_MS) {
  if (prefs?.autoCheck === false)
    return false;
  const t = prefs?.lastCheckedAt;
  return !(typeof t === "number" && Number.isFinite(t) && t > 0 && nowMs - t < intervalMs);
}
var formatUpdateAvailableMessage = (v) => v ? `An update is available for ${AGY_PLUGIN_ID} (current: ${v}).` : `An update is available for ${AGY_PLUGIN_ID}.`;
var formatUpToDateMessage = (v) => v ? `${AGY_PLUGIN_ID} is up to date (${v}).` : `${AGY_PLUGIN_ID} is up to date.`;
var formatLocalInstallMessage = (p) => p ? `${AGY_PLUGIN_ID} is loaded from a local path (${p}); in-app updates apply only to package installs.` : `${AGY_PLUGIN_ID} is loaded from a local path; in-app updates apply only to package installs.`;
async function runAgyUpdateFlow(adapter, options) {
  if (adapter.isAborted())
    return;
  const st = adapter.getStatus();
  if (st !== "idle") {
    if (options.manual) {
      adapter.showInfo(st === "updating" ? "An opencode-agy-client update is already installing." : "An update check is already in progress.");
    }
    return;
  }
  adapter.setStatus("checking");
  try {
    const install = findAgyPluginInstall(await adapter.listPlugins());
    if (adapter.isAborted())
      return;
    if (install.kind !== "package") {
      adapter.setUpdateAvailable?.(false);
      if (options.manual) {
        adapter.showInfo(adapter.describeUnavailableInstall ? adapter.describeUnavailableInstall(install) : install.kind === "local" ? formatLocalInstallMessage(install.path) : "opencode-agy-client is not loaded as an npm package.");
      }
      return;
    }
    const checked = findAgyPluginInstall(await adapter.checkPlugin(install.target));
    if (adapter.isAborted())
      return;
    await adapter.recordLastCheckedAt(Date.now());
    if (adapter.isAborted())
      return;
    const resolved = checked.kind === "package" ? checked : install;
    adapter.setUpdateAvailable?.(resolved.outdated);
    if (!resolved.outdated) {
      if (options.manual)
        adapter.showInfo(formatUpToDateMessage(resolved.version));
      return;
    }
    if (!options.manual) {
      adapter.showAutoUpdateAvailable(resolved.version, resolved);
      return;
    }
    if (!await adapter.confirmInstall(resolved.version) || adapter.isAborted())
      return;
    adapter.setStatus("updating");
    const stopUpdating = adapter.showUpdating?.();
    try {
      await adapter.updatePlugin(resolved.target);
    } finally {
      if (typeof stopUpdating === "function")
        stopUpdating();
    }
    if (adapter.isAborted())
      return;
    adapter.setUpdateAvailable?.(false);
    adapter.showUpdated();
  } catch (err) {
    if (!adapter.isAborted() && (options.manual || adapter.reportAutoCheckErrors === true))
      adapter.showError(formatRpcError(err));
  } finally {
    adapter.setStatus("idle");
  }
}
function scheduleAutoUpdateCheck(check, options) {
  const delayMs = options?.delayMs ?? AUTO_UPDATE_DELAY_MS;
  const run = () => {
    if (check.isDisposed?.() !== true && check.shouldCheck())
      check.run();
  };
  if (options?.schedule)
    return options.schedule(run, delayMs);
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}
var QUOTA_INDICATOR_OPTIONS = ["auto", true, false];
var AUTH_METHOD_OPTIONS = [
  "",
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform"
];
var SETTINGS_ERROR_CODES = new Set([
  "token_env_locked",
  "invalid_token",
  "port_env_locked",
  "invalid_port",
  "invalid_auth_method",
  "invalid_input",
  "storage_failed"
]);
function parseEffectiveSettings(raw) {
  if (!isRecord(raw))
    return;
  const g = (k) => isRecord(raw[k]) ? raw[k] : {};
  const tui = g("tui"), gui = g("gui"), upd = g("updates"), cm = g("codeMode"), qb = g("quotaBridge"), mf = g("mcpForward");
  return {
    tui: { quotaIndicator: tui.quotaIndicator ?? "auto", sidebar: tui.sidebar !== false, commands: tui.commands !== false },
    gui: { quotaPill: gui.quotaPill !== false, commands: gui.commands !== false },
    updates: { autoCheck: upd.autoCheck !== false },
    codeMode: { enabled: cm.enabled !== false, mcpAllow: strArr2(cm.mcpAllow), mcpDeny: strArr2(cm.mcpDeny) },
    skills: raw.skills !== false,
    worktrees: raw.worktrees !== false,
    quotaBridge: { enabled: qb.enabled !== false, port: typeof qb.port === "number" ? qb.port : 0 },
    authMethod: raw.authMethod ?? "",
    mcpForward: { enabled: mf.enabled !== false, allow: strArr2(mf.allow), deny: strArr2(mf.deny) }
  };
}
function parseSettingsSnapshot(raw) {
  const payload = unwrapData(raw, "effective");
  const effective = payload ? parseEffectiveSettings(payload.effective) : undefined;
  if (!payload || !effective)
    return;
  const tRaw = isRecord(payload.quotaBridgeToken) ? payload.quotaBridgeToken : {};
  const pRaw = isRecord(payload.quotaBridgePort) ? payload.quotaBridgePort : {};
  const masked = optStr(tRaw.masked);
  const legacy = optStr(payload.legacyOptionsNotice);
  return {
    effective,
    overrides: isRecord(payload.overrides) ? payload.overrides : {},
    quotaBridgeToken: {
      configured: tRaw.configured === true,
      source: tRaw.source ?? "none",
      readOnly: tRaw.readOnly === true,
      ...masked ? { masked } : {}
    },
    quotaBridgePort: {
      port: typeof pRaw.port === "number" ? pRaw.port : 0,
      source: pRaw.source ?? "default",
      readOnly: pRaw.readOnly === true
    },
    ...legacy ? { legacyOptionsNotice: legacy } : {},
    availableMcpServers: Array.isArray(payload.availableMcpServers) ? payload.availableMcpServers.filter((x) => isRecord(x) && optStr(x.name)) : [],
    updatedAt: typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now()
  };
}
function parseSettingsChangedEvent(raw) {
  const payload = unwrapData(raw, "effective");
  const snapshot = payload ? parseSettingsSnapshot(payload) : undefined;
  if (!payload || !snapshot)
    return;
  return { ...snapshot, requiresRefresh: payload.requiresRefresh === true, changedKeys: strArr2(payload.changedKeys) };
}
var cycleIn = (arr, current, dir) => {
  const i = arr.indexOf(current);
  return arr[((i >= 0 ? i : 0) + dir + arr.length) % arr.length];
};
var cycleQuotaIndicator = (cur, dir = 1) => cycleIn(QUOTA_INDICATOR_OPTIONS, cur, dir);
var cycleAuthMethod = (cur, dir = 1) => cycleIn(AUTH_METHOD_OPTIONS, cur, dir);
var formatQuotaIndicatorLabel = (v) => v === "auto" ? "Auto" : v ? "On" : "Off";
var formatAuthMethodLabel = (v) => v === "" ? "Auto (default)" : v;
function buildMcpServerRowEntries(availableServers, allow, deny, scope) {
  const allowSet = new Set(allow), denySet = new Set(deny), seen = new Set;
  const entries = [];
  for (const s of availableServers) {
    const name = s.name.trim();
    if (!name || seen.has(name))
      continue;
    seen.add(name);
    entries.push({
      name,
      available: true,
      eligible: scope === "codeMode" ? s.codeModeEligible : s.forwardEligible,
      allow: allowSet.has(name),
      deny: denySet.has(name),
      server: s
    });
  }
  for (const name of new Set([...allow, ...deny])) {
    if (!name.trim() || seen.has(name))
      continue;
    seen.add(name);
    entries.push({ name, available: false, eligible: false, allow: allowSet.has(name), deny: denySet.has(name) });
  }
  return entries;
}
function resolveQuotaBridgeTokenState(info) {
  const masked = info.masked || "••••••••";
  return info.readOnly ? { kind: "env", masked } : info.source === "storage" ? { kind: "stored", masked } : { kind: "auto" };
}
var resolveQuotaBridgePortState = (info) => info.readOnly ? "env" : info.source === "storage" ? "stored" : "auto";
function validateQuotaBridgePortInput(raw) {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "0")
    return { ok: true, port: null };
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? { ok: true, port: parsed } : { ok: false, message: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto)." };
}
function validateQuotaBridgeTokenInput(raw) {
  if (raw !== raw.trim())
    return { ok: false, message: "Quota Bridge token must not contain leading or trailing whitespace." };
  return raw.length >= QUOTA_BRIDGE_TOKEN_MIN_LENGTH ? { ok: true, token: raw } : { ok: false, message: `Quota Bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.` };
}
function extractSettingsErrorCode(err) {
  if (!isRecord(err))
    return;
  const code = isRecord(err.data) ? err.data.code : err.code;
  return typeof code === "string" && SETTINGS_ERROR_CODES.has(code) ? code : undefined;
}
var SETTINGS_ERROR_FALLBACKS = {
  token_env_locked: "Quota bridge token is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN).",
  invalid_token: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`,
  port_env_locked: "Quota bridge port is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT).",
  invalid_port: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).",
  invalid_auth_method: "Invalid authentication method."
};
function formatSettingsError(err) {
  const code = extractSettingsErrorCode(err);
  const rawDataMsg = isRecord(err) && isRecord(err.data) && typeof err.data.message === "string" ? normalizeSingleLine(err.data.message) : "";
  const rawErrMsg = err instanceof Error && err.message.trim() ? normalizeSingleLine(err.message) : isRecord(err) && typeof err.message === "string" && err.message.trim() ? normalizeSingleLine(err.message) : "";
  if (!rawDataMsg && !rawErrMsg && code && SETTINGS_ERROR_FALLBACKS[code])
    return SETTINGS_ERROR_FALLBACKS[code];
  const message = rawDataMsg || formatRpcError(err);
  if (code === "token_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_TOKEN/i.test(message))
    return `${message} (OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)`;
  if (code === "port_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_PORT/i.test(message))
    return `${message} (OPENCODE_AGY_QUOTA_BRIDGE_PORT)`;
  return message;
}
function countSettingsOverrides(overrides) {
  if (!overrides)
    return 0;
  let count = 0;
  for (const v of Object.values(overrides)) {
    if (v === undefined)
      continue;
    if (isRecord(v)) {
      for (const [k, fv] of Object.entries(v)) {
        if (fv !== undefined && (k !== "hasTokenOverride" || fv === true))
          count += 1;
      }
    } else {
      count += 1;
    }
  }
  return count;
}
var quotaIndicatorToSelectValue = (v) => v === true ? "true" : v === false ? "false" : "auto";
var selectValueToQuotaIndicator = (v) => v === "true" ? true : v === "false" ? false : "auto";
var TUI_QUOTA_INDICATOR_SELECT_OPTIONS = [
  { value: "auto", label: "Auto (hide when opencode-quota is active)" },
  { value: "true", label: "Always show" },
  { value: "false", label: "Hidden" }
];
var AUTH_METHOD_SELECT_OPTIONS = [
  { value: "", label: "Default (auto)" },
  { value: "oauth-personal", label: "OAuth Personal (oauth-personal)" },
  { value: "oauth-business", label: "OAuth Business (oauth-business)" },
  { value: "gemini-api-key", label: "Gemini API Key (gemini-api-key)" },
  { value: "agent-platform", label: "Agent Platform (agent-platform)" }
];
var AGY_SETTINGS_CONTROL_ROWS = [
  {
    section: "desktop-tui",
    rowId: "gui.quotaPill",
    id: "agy-gui-quota-pill",
    title: "Desktop quota pill",
    tuiLabel: "Composer quota pill",
    description: "Show the Antigravity quota and status pill above the composer in OpenCode Desktop.",
    tuiDesc: "Show the Antigravity quota pill in the OpenCode Desktop composer.",
    keywords: "antigravity agy gui desktop quota pill composer badge",
    kind: "switch",
    read: (e) => e.gui.quotaPill,
    overridden: (o) => o.gui?.quotaPill !== undefined,
    patch: (next) => ({ gui: { quotaPill: next } })
  },
  {
    section: "desktop-tui",
    rowId: "gui.commands",
    id: "agy-gui-commands",
    title: "Desktop command palette actions",
    tuiLabel: "Desktop palette actions",
    description: "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette.",
    tuiDesc: "Register Antigravity actions in the OpenCode Desktop command palette.",
    keywords: "antigravity agy gui desktop commands palette",
    kind: "switch",
    read: (e) => e.gui.commands,
    overridden: (o) => o.gui?.commands !== undefined,
    patch: (next) => ({ gui: { commands: next } })
  },
  {
    section: "desktop-tui",
    rowId: "tui.quotaIndicator",
    id: "agy-tui-quota-indicator",
    title: "TUI quota badge",
    tuiLabel: "Quota indicator",
    description: "Show the Antigravity quota badge in the TUI prompt footer (Auto hides when opencode-quota is active).",
    tuiDesc: "Prompt footer quota badge: Auto hides when opencode-quota is active, On always shows, Off hides.",
    searchDesc: "Control the Antigravity quota badge in the TUI prompt footer",
    keywords: "antigravity agy tui quota indicator footer badge auto",
    kind: "select",
    options: TUI_QUOTA_INDICATOR_SELECT_OPTIONS,
    read: (e) => e.tui.quotaIndicator,
    readSelect: (e) => quotaIndicatorToSelectValue(e.tui.quotaIndicator),
    overridden: (o) => o.tui?.quotaIndicator !== undefined,
    patch: (next) => ({ tui: { quotaIndicator: next } }),
    patchSelect: (v) => ({ tui: { quotaIndicator: selectValueToQuotaIndicator(v) } }),
    formatTuiValue: (e) => formatQuotaIndicatorLabel(e.tui.quotaIndicator),
    cycle: (e, dir) => ({ tui: { quotaIndicator: cycleQuotaIndicator(e.tui.quotaIndicator, dir) } })
  },
  {
    section: "desktop-tui",
    rowId: "tui.sidebar",
    id: "agy-tui-sidebar",
    title: "TUI sidebar quota panel",
    tuiLabel: "Sidebar quota panel",
    description: "Show Antigravity quota groups and alerts in the TUI sidebar.",
    keywords: "antigravity agy tui sidebar quota panel",
    kind: "switch",
    read: (e) => e.tui.sidebar,
    overridden: (o) => o.tui?.sidebar !== undefined,
    patch: (next) => ({ tui: { sidebar: next } })
  },
  {
    section: "desktop-tui",
    rowId: "tui.commands",
    id: "agy-tui-commands",
    title: "TUI command palette actions",
    tuiLabel: "Command palette actions",
    description: "Register Antigravity commands in the TUI command palette.",
    tuiDesc: "Show status, quota, refresh, and update commands in the palette. Settings stays reachable.",
    keywords: "antigravity agy tui commands palette",
    kind: "switch",
    read: (e) => e.tui.commands,
    overridden: (o) => o.tui?.commands !== undefined,
    patch: (next) => ({ tui: { commands: next } })
  },
  {
    section: "updates",
    rowId: "updates.autoCheck",
    id: "agy-updates-auto-check",
    title: "Automatic update checks",
    tuiLabel: "Automatic update checks",
    description: "Check for opencode-agy-client npm package updates every 24 hours.",
    tuiDesc: "Check for new npm versions of opencode-agy-client every 24 hours.",
    keywords: "antigravity agy updates auto check 24h npm",
    kind: "switch",
    read: (e) => e.updates.autoCheck,
    overridden: (o) => o.updates?.autoCheck !== undefined,
    patch: (next) => ({ updates: { autoCheck: next } })
  },
  {
    section: "bridges",
    rowId: "codeMode.enabled",
    id: "agy-bridge-code-mode",
    title: "Code Mode bridge",
    tuiLabel: "Read-only Code Mode",
    description: "Expose the read-only Code Mode MCP server (code) to Antigravity sessions.",
    tuiDesc: "Expose the isolated read-only Code Mode MCP server to Antigravity sessions.",
    searchDesc: "Expose the read-only Code Mode MCP server to Antigravity sessions",
    keywords: "antigravity agy bridge codemode code mode mcp",
    kind: "switch",
    read: (e) => e.codeMode.enabled,
    overridden: (o) => o.codeMode?.enabled !== undefined,
    patch: (next) => ({ codeMode: { enabled: next } })
  },
  {
    section: "bridges",
    rowId: "skills",
    id: "agy-bridge-skills",
    title: "Skills bridge",
    tuiLabel: "OpenCode skills bridge",
    description: "Expose the read-only opencode-skill MCP server for OpenCode skills.",
    tuiDesc: "Expose read-only opencode-skill tools so Antigravity can load OpenCode skills.",
    keywords: "antigravity agy bridge skills opencode-skill mcp",
    kind: "switch",
    read: (e) => e.skills,
    overridden: (o) => o.skills !== undefined,
    patch: (next) => ({ skills: next })
  },
  {
    section: "bridges",
    rowId: "worktrees",
    id: "agy-bridge-worktrees",
    title: "Worktrees bridge",
    tuiLabel: "OpenCode worktrees bridge",
    description: "Expose the opencode-worktree MCP server for git worktree management.",
    tuiDesc: "Expose opencode-worktree tools for listing, creating, and moving session worktrees.",
    keywords: "antigravity agy bridge worktrees git opencode-worktree mcp",
    kind: "switch",
    read: (e) => e.worktrees,
    overridden: (o) => o.worktrees !== undefined,
    patch: (next) => ({ worktrees: next })
  },
  {
    section: "bridges",
    rowId: "authMethod",
    id: "agy-bridge-auth-method",
    title: "Fallback authentication method",
    tuiLabel: "Fallback auth method",
    description: "Authentication method passed to agy acp when no explicit account login is configured.",
    tuiDesc: "Fallback ACP auth method when no explicit provider credential is set.",
    keywords: "antigravity agy auth authentication oauth gemini-api-key agent-platform",
    kind: "select",
    options: AUTH_METHOD_SELECT_OPTIONS,
    read: (e) => e.authMethod,
    readSelect: (e) => e.authMethod,
    overridden: (o) => o.authMethod !== undefined,
    patch: (next) => ({ authMethod: next }),
    patchSelect: (v) => ({ authMethod: v }),
    formatTuiValue: (e) => formatAuthMethodLabel(e.authMethod),
    cycle: (e, dir) => ({ authMethod: cycleAuthMethod(e.authMethod, dir) })
  },
  {
    section: "mcp-forward",
    rowId: "mcpForward.enabled",
    id: "agy-mcp-forward-enabled",
    title: "Enable MCP forwarding",
    tuiLabel: "MCP forwarding to ACP",
    description: "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions.",
    tuiDesc: "Forward allowlisted OpenCode MCP servers directly to agy acp sessions.",
    keywords: "antigravity agy mcpForward mcp forwarding allow deny acp",
    kind: "switch",
    read: (e) => e.mcpForward.enabled,
    overridden: (o) => o.mcpForward?.enabled !== undefined,
    patch: (next) => ({ mcpForward: { enabled: next } })
  },
  {
    section: "quota-bridge",
    rowId: "quotaBridge.enabled",
    id: "agy-quota-bridge-enabled",
    title: "Enable local quota bridge",
    tuiLabel: "Quota HTTP bridge",
    description: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota.",
    tuiDesc: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota (applies immediately).",
    keywords: "antigravity agy quotaBridge quota bridge http opencode-quota",
    kind: "switch",
    read: (e) => e.quotaBridge.enabled,
    overridden: (o) => o.quotaBridge?.enabled !== undefined,
    patch: (next) => ({ quotaBridge: { enabled: next } }),
    toastMessage: (next) => next ? "Local quota bridge enabled." : "Local quota bridge disabled."
  }
];
var AGY_CONTROL_BY_ROW_ID = new Map(AGY_SETTINGS_CONTROL_ROWS.map((c) => [c.rowId, c]));
var AGY_COMMAND_DESCRIPTORS = [
  { id: "status", title: "Antigravity: Show status", description: "Show Antigravity ACP bridge and session status", keywords: "antigravity agy acp status", group: "Antigravity", section: "session" },
  { id: "status.verbose", title: "Antigravity: Show verbose status", description: "Show detailed Antigravity ACP diagnostics and session state", keywords: "antigravity agy acp status verbose diagnostics", group: "Antigravity", section: "session" },
  { id: "quota", title: "Antigravity: Show quota", description: "Fetch and display remaining Antigravity model quota", keywords: "antigravity agy quota usage limits", group: "Antigravity", section: "model" },
  { id: "refresh", title: "Antigravity: Refresh ACP session", description: "Drop the active Antigravity ACP process while preserving OpenCode chat history", keywords: "antigravity agy acp refresh reset restart", group: "Antigravity", section: "session" },
  { id: "update.check", title: "Antigravity: Check for updates", description: "Check for opencode-agy-client updates and install if available", keywords: "antigravity agy update upgrade version check", group: "Antigravity", section: "general" },
  { id: "update.auto", title: "Antigravity: Toggle automatic update checks", description: "Toggle automatic 24-hour update checks for opencode-agy-client", keywords: "antigravity agy update auto check toggle", group: "Antigravity", section: "general" }
];
var AUTO_UPDATE_COMMAND_TITLES = {
  on: "Antigravity: Automatic update checks (On)",
  off: "Antigravity: Automatic update checks (Off)"
};

// src/gui-helpers.ts
var GUI_PROVIDER_ID = "agy-client";
var nonEmpty = (v) => typeof v === "string" && v.trim() ? v.trim() : undefined;
function resolveGuiSessionDirectory(session) {
  return nonEmpty(session?.location?.directory) ?? nonEmpty(session?.directory);
}
function toGuiServerConnection(serverId, ref, fallbackClient) {
  if (!ref || ref.connected !== true)
    return;
  return { serverId, connected: true, client: ref.client ?? fallbackClient, ...ref.data ? { data: ref.data } : {} };
}
function resolveGuiServerConnection(session, servers, fallbackClient) {
  if (!session)
    return;
  const ss = session.server;
  const rawId = nonEmpty(ss?.id) ?? "";
  const live = (rawId ? servers?.get(rawId) : undefined) ?? ss;
  if (!live)
    return;
  const serverId = nonEmpty(live.id) ?? (rawId || "default");
  return toGuiServerConnection(serverId, { ...live, client: live.client ?? ss?.client, data: live.data ?? ss?.data }, fallbackClient);
}
var isSameGuiServerConnection = (a, b) => a.serverId === b.serverId && a.connected === b.connected && a.client === b.client && a.data === b.data;
function combineAbortSignals(...signals) {
  const active = signals.filter((s) => s !== undefined);
  if (active.length <= 1)
    return active[0];
  return active.find((s) => s.aborted) ?? (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function" ? AbortSignal.any(active) : active[0]);
}
function buildGuiRpcOptions(directory, signal) {
  return !directory && !signal ? undefined : { ...directory ? { location: { directory } } : {}, ...signal ? { signal } : {} };
}
function resolveGuiRpcTarget(session, fallbackClient, signal) {
  const directory = resolveGuiSessionDirectory(session);
  const sessionID = nonEmpty(session?.id);
  const options = buildGuiRpcOptions(directory, signal);
  return {
    client: session?.server?.client ?? fallbackClient,
    serverId: nonEmpty(session?.server?.id) ?? "default",
    ...sessionID ? { sessionID } : {},
    ...directory ? { directory } : {},
    ...options ? { options } : {}
  };
}
function resolveGuiQuotaRequest(serverId, directory, refreshTick) {
  const dir = nonEmpty(directory);
  return { serverId: nonEmpty(serverId) ?? "default", ...dir ? { directory: dir } : {}, refreshTick };
}
var isSameGuiQuotaRequest = (a, b) => a.serverId === b.serverId && a.directory === b.directory && a.refreshTick === b.refreshTick;
function selectServerQuotaEntries(serverId, fetched, manual, ...extra) {
  const cands = [fetched, manual, ...extra].filter((s) => s !== undefined && s.serverId === serverId).sort((a, b) => b.updatedAt - a.updatedAt);
  return cands[0]?.entries ?? [];
}
var quotaLevelToPillTone = (level) => level === "low" ? "danger" : level === "warn" ? "warning" : "success";
var quotaLevelToPillIcon = (level) => level === "low" ? "circle-exclamation" : level === "warn" ? "warning" : "status";
var formatGuiPillLabel = (badge) => `${badge.prefix.trim()}${badge.pctText}${badge.resetText}`;
var formatGuiQuotaRowDetail = (badge) => `${badge.pctText.trim()}${badge.resetText}`;
function buildComposerPillView(input) {
  if (input.providerID !== GUI_PROVIDER_ID)
    return;
  const nowMs = input.nowMs ?? Date.now();
  const alertInput = { block: input.block, alert: input.alert };
  const activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  const sidebarAlert = formatSidebarAlert(input.alert, input.block, nowMs);
  const quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs, alertInput);
  const idleIcon = input.idleIcon ?? "status";
  const capsule = quotaBadge ? { label: formatGuiPillLabel(quotaBadge), icon: quotaBadge.level === "ok" ? idleIcon : quotaLevelToPillIcon(quotaBadge.level), tone: quotaLevelToPillTone(quotaBadge.level), quotaDetail: formatGuiQuotaRowDetail(quotaBadge) } : sidebarAlert || input.hasError ? { label: "AGY", icon: "warning", tone: "warning", quotaDetail: "unavailable" } : { label: input.loading ? "AGY …" : "AGY", icon: idleIcon, tone: undefined, quotaDetail: input.loading ? "loading…" : undefined };
  const alertDetail = activeBlock?.kind === "tos_disabled" ? "ToS" : activeBlock?.kind === "cooldown" ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}` : undefined;
  const rows = [
    ...sidebarAlert ? [{
      id: "alert",
      label: sidebarAlert.text,
      icon: sidebarAlert.level === "low" ? "circle-exclamation" : "warning",
      tone: sidebarAlert.level === "low" ? "danger" : "warning",
      ...alertDetail ? { detail: alertDetail } : {}
    }] : [],
    ...normalizeQuotaEntries(input.entries).map((item) => {
      const level = quotaLevel(item.pct);
      return {
        id: `bucket-${item.index}`,
        label: item.label,
        icon: quotaLevelToPillIcon(level),
        tone: quotaLevelToPillTone(level),
        detail: `${item.pct}%${formatBadgeReset(item.entry, item.pct, nowMs)}`
      };
    }),
    { id: "status", label: "Show status", icon: "info", run: input.actions.showStatus },
    { id: "status-verbose", label: "Show verbose status", icon: "code-lines", run: input.actions.showVerboseStatus },
    { id: "quota", label: "Show quota", icon: "speed-test", ...capsule.quotaDetail ? { detail: capsule.quotaDetail } : {}, ...capsule.tone ? { tone: capsule.tone } : {}, run: input.actions.showQuota },
    { id: "refresh", label: "Refresh ACP session", icon: "refresh", run: input.actions.refreshSession },
    ...input.actions.checkForUpdates ? [
      input.updateAvailable ? { id: "update", label: "Update available", detail: "Install", icon: "download", tone: "success", run: input.actions.checkForUpdates } : { id: "update", label: "Check for updates", icon: "download", run: input.actions.checkForUpdates }
    ] : []
  ];
  return { label: capsule.label, icon: capsule.icon, ...capsule.tone ? { tone: capsule.tone } : {}, title: "Antigravity", rows };
}
var AGY_SETTINGS_PAGE_ID = "antigravity";
var TUI_QUOTA_INDICATOR_SELECT_OPTIONS2 = TUI_QUOTA_INDICATOR_SELECT_OPTIONS;
var AUTH_METHOD_SELECT_OPTIONS2 = AUTH_METHOD_SELECT_OPTIONS;
var MCP_ACCESS_SELECT_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" }
];
var PAGE_SEARCH_ENTRY = {
  id: AGY_SETTINGS_PAGE_ID,
  title: "Antigravity",
  description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings",
  keywords: "antigravity agy acp plugin settings"
};
var EXTRA_SEARCH_ENTRIES = [
  { id: "agy-updates-check-now", title: "Check for updates", description: "Check npm for a newer opencode-agy-client release and install if available", keywords: "antigravity agy update upgrade version check now" },
  { id: "agy-codemode-mcp", title: "Code Mode MCP access", description: "Choose which read-only OpenCode MCP servers are allowed or denied in Code Mode", keywords: "antigravity agy codemode mcpAllow mcpDeny allowlist denylist mcp servers" },
  { id: "agy-quota-bridge-token", title: "Quota bridge access token", description: "Manage the optional fixed access token for the local quota bridge", keywords: "antigravity agy quotaBridge token secret bearer auth" },
  { id: "agy-quota-bridge-port", title: "Quota bridge port", description: "Use a fixed localhost port (1 to 65535) for the local quota bridge, or an automatic localhost port", keywords: "antigravity agy quotaBridge port localhost http fixed auto" },
  { id: "agy-settings-reset", title: "Reset Antigravity settings", description: "Clear saved settings and revert to defaults", keywords: "antigravity agy reset defaults saved clear" }
];
var AGY_SETTINGS_SEARCH_ENTRIES = [
  PAGE_SEARCH_ENTRY,
  ...AGY_SETTINGS_CONTROL_ROWS.map((c) => ({
    id: c.id,
    title: c.title,
    description: c.searchDesc ?? c.description.replace(/\.$/, ""),
    keywords: c.keywords
  })),
  ...EXTRA_SEARCH_ENTRIES
];
function resolveGuiSettingsServerConnection(session, servers, fallbackClient) {
  const fromSession = resolveGuiServerConnection(session, servers, fallbackClient);
  if (fromSession)
    return fromSession;
  const ids = ["sidecar", ...typeof servers?.list === "function" ? servers.list() : []];
  for (const id of ids) {
    const candidate = servers?.get(id);
    const conn = candidate && toGuiServerConnection(nonEmpty(candidate.id) ?? id, candidate, fallbackClient);
    if (conn)
      return conn;
  }
  return;
}
function describeAvailableMcpServer(server, scope) {
  const parts = [server.type, server.status];
  if (server.disabled === true)
    parts.push("disabled in config");
  if (scope === "codeMode") {
    if (server.codemode === false)
      parts.push("disabled by codemode: false");
    else if (!server.codeModeEligible)
      parts.push("requires a local stdio server");
  } else if (!server.forwardEligible) {
    parts.push("not available for forwarding");
  }
  return parts.join(" · ");
}
function buildMcpServerRows(availableServers, allow, deny, scope) {
  return buildMcpServerRowEntries(availableServers, allow, deny, scope).map((entry) => {
    const mode = entry.deny ? "deny" : entry.allow ? "allow" : "default";
    return {
      name: entry.name,
      mode,
      available: entry.available,
      eligible: entry.eligible,
      description: entry.server ? describeAvailableMcpServer(entry.server, scope) : `Configured in ${mode} list (not currently in OpenCode MCP config)`
    };
  });
}
function applyMcpServerMode(allow, deny, serverName, mode) {
  const target = serverName.trim();
  const dedupe = (arr) => [...new Set(arr.map((x) => x.trim()).filter(Boolean))].filter((x) => x !== target);
  const nextAllow = dedupe(allow), nextDeny = dedupe(deny);
  if (target) {
    if (mode === "allow")
      nextAllow.push(target);
    if (mode === "deny")
      nextDeny.push(target);
  }
  return { allow: nextAllow, deny: nextDeny };
}
function formatQuotaBridgeTokenDescription(tokenInfo) {
  const state = resolveQuotaBridgeTokenState(tokenInfo);
  const masked = tokenInfo.masked ? ` (${tokenInfo.masked})` : "";
  if (state.kind === "env") {
    return `Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_TOKEN${masked}. Read-only; unset the environment variable to manage the token here.`;
  }
  if (state.kind === "stored" && tokenInfo.configured) {
    return `Saved token${masked}. Enter a new token (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters) to replace it, or clear it below.`;
  }
  return `No fixed token set (using a temporary per-session token). Enter at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters to set one.`;
}
function formatQuotaBridgePortDescription(portInfo) {
  const shownPort = portInfo.port > 0 ? String(portInfo.port) : "Auto (OS-assigned)";
  const st = resolveQuotaBridgePortState(portInfo);
  if (st === "env")
    return `Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_PORT (${shownPort}). Read-only; unset the environment variable to manage the port here.`;
  if (st === "stored")
    return `Fixed localhost port ${shownPort}. Enter a new port from 1 to 65535, or 0 to use Auto.`;
  return "Automatic localhost port. Enter a number from 1 to 65535 to set a fixed port, or 0 for Auto.";
}

// src/gui.ts
var RECONNECT_DEBOUNCE_MS = 2000;
var AGY_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' + 'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' + '<ellipse cx="8" cy="8" rx="6.3" ry="3.15" transform="rotate(-30 8 8)"/>' + '<circle cx="8" cy="8" r="2.25"/>' + "</svg>";
var UpdatePrefsSchema = import_effect.Schema.Struct({
  autoCheck: import_effect.Schema.Boolean,
  lastCheckedAt: import_effect.Schema.Number
});
var gui_default = import_gui.Plugin.define({
  icons: {
    antigravity: AGY_ICON_SVG
  },
  stores: {
    updatePrefs: import_gui.Store.global(UpdatePrefsSchema, {
      autoCheck: true,
      lastCheckedAt: 0
    })
  },
  setup(ctx) {
    const agyIcon = ctx.icons.antigravity;
    const [guiState, updateGuiState] = ctx.storage.memory("agy-quota-state-v2", {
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
          commands: true
        },
        settingsSnapshot: undefined,
        settingsLoading: false,
        settingsSaving: false,
        settingsError: undefined,
        settingsNeedsRefresh: false,
        tokenDraft: "",
        portDraft: ""
      }
    });
    const updatePrefs = () => ctx.stores.updatePrefs.value;
    let autoCheckOverride;
    let updateStatus = "idle";
    let cancelAutoUpdateCheck;
    function setUpdateStatus(next) {
      updateStatus = next;
      updateGuiState((draft) => {
        draft.updateStatus = next;
      });
    }
    function getUpdatePrefs() {
      const value = updatePrefs();
      return {
        autoCheck: autoCheckOverride ?? value.autoCheck,
        lastCheckedAt: value.lastCheckedAt
      };
    }
    function setUpdatePrefs(patch) {
      if (typeof patch.autoCheck === "boolean")
        autoCheckOverride = patch.autoCheck;
      if (patch.autoCheck === false && cancelAutoUpdateCheck !== undefined) {
        cancelAutoUpdateCheck();
        cancelAutoUpdateCheck = undefined;
      }
      ctx.stores.updatePrefs.update((draft) => {
        if (typeof patch.autoCheck === "boolean")
          draft.autoCheck = patch.autoCheck;
        if (typeof patch.lastCheckedAt === "number")
          draft.lastCheckedAt = patch.lastCheckedAt;
        return;
      });
    }
    function isCommandsEnabled() {
      return guiState.effectiveGui?.commands ?? true;
    }
    function isQuotaPillEnabled() {
      return guiState.effectiveGui?.quotaPill ?? true;
    }
    function currentPortDraft() {
      const value = guiState.portDraft;
      return typeof value === "string" ? value : "";
    }
    const lastQuotaFetchByServer = new Map;
    const lastClientByServer = new Map;
    const quotaSeq = createQuotaSequenceGuard();
    let stopActiveSubscription;
    let stopActiveSettingsSubscription;
    let activeSettingsConnection;
    function serverIdForSessionID(sessionID) {
      if (!sessionID)
        return;
      const match = ctx.sessions.list().find((entry) => entry.id === sessionID);
      const id = match?.server?.id;
      return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
    }
    function applyBlockAlert(serverId, transition) {
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (transition.block.kind === "none") {
          delete draft.blocks[serverId];
        } else {
          draft.blocks[serverId] = transition.block;
        }
        if (transition.alert === "") {
          delete draft.alerts[serverId];
        } else {
          draft.alerts[serverId] = transition.alert;
        }
      });
    }
    function clearServerQuotaState(serverId) {
      lastQuotaFetchByServer.delete(serverId);
      applyBlockAlert(serverId, nextBlockAlertState({ block: guiState.blocks?.[serverId], alert: guiState.alerts?.[serverId] }, { kind: "session_reset" }));
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        delete draft.manualQuotas[serverId];
        delete draft.pushedQuotas[serverId];
      });
    }
    function bumpRefreshTick() {
      updateGuiState((draft) => {
        draft.refreshTick += 1;
      });
    }
    function applyServerQuota(serverId, entries, updatedAt, source) {
      lastQuotaFetchByServer.set(serverId, updatedAt);
      applyBlockAlert(serverId, nextBlockAlertState({ block: guiState.blocks?.[serverId], alert: guiState.alerts?.[serverId] }, { kind: "quota_updated" }));
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        const snapshot = {
          serverId,
          entries: entries.map((entry) => ({ ...entry })),
          updatedAt
        };
        if (source === "manual") {
          draft.manualQuotas[serverId] = snapshot;
        } else {
          draft.pushedQuotas[serverId] = snapshot;
        }
      });
    }
    function applyServerBlock(serverId, block) {
      quotaSeq.invalidate();
      applyBlockAlert(serverId, nextBlockAlertState({ block: guiState.blocks?.[serverId], alert: guiState.alerts?.[serverId] }, { kind: "state_changed", block }));
    }
    function applyServerError(serverId, err) {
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
    function applySettingsSnapshot(snapshot, options) {
      setUpdatePrefs({ autoCheck: snapshot.effective.updates.autoCheck });
      updateGuiState((draft) => {
        draft.settingsSnapshot = snapshot;
        draft.settingsError = undefined;
        draft.effectiveGui = {
          quotaPill: snapshot.effective.gui.quotaPill,
          commands: snapshot.effective.gui.commands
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
    function stopSubscription() {
      const stop = stopActiveSubscription;
      if (!stop)
        return;
      try {
        stop();
      } catch {}
    }
    function stopSettingsSubscription() {
      const stop = stopActiveSettingsSubscription;
      activeSettingsConnection = undefined;
      if (!stop)
        return;
      try {
        stop();
      } catch {}
    }
    function keyedConnection(source, start) {
      let stopActive;
      const stop = () => {
        const active = stopActive;
        stopActive = undefined;
        if (!active)
          return;
        try {
          active();
        } catch {}
      };
      import_gui.createKeyed(source, (conn) => {
        const subController = new AbortController;
        const onPluginAbort = () => subController.abort();
        ctx.signal.addEventListener("abort", onPluginAbort, { once: true });
        const stopHandlers = start(conn, subController);
        stopActive = () => {
          ctx.signal.removeEventListener("abort", onPluginAbort);
          subController.abort();
          stopHandlers();
        };
      }, {
        equals: isSameGuiServerConnection,
        otherwise: stop
      });
      return stop;
    }
    function resolveTarget(session, signal) {
      return resolveGuiRpcTarget(session ?? ctx.sessions.current(), ctx.client, signal);
    }
    function resolveSettingsTarget(conn, signal) {
      const session = ctx.sessions.current();
      const resolvedConn = conn ?? activeSettingsConnection ?? resolveGuiSettingsServerConnection(session, ctx.servers, ctx.client);
      if (resolvedConn) {
        const directory = resolveGuiSessionDirectory(session);
        const options = buildGuiRpcOptions(directory, signal);
        return {
          client: resolvedConn.client,
          serverId: resolvedConn.serverId,
          ...directory ? { directory } : {},
          ...options ? { options } : {}
        };
      }
      return resolveTarget(session, signal);
    }
    function activeAgySession() {
      const session = ctx.sessions.current();
      const model = ctx.screen.current()?.composer.model();
      if (!session || model?.providerID !== GUI_PROVIDER_ID)
        return;
      return session;
    }
    async function fetchSettings(conn, options) {
      const combinedSignal = combineAbortSignals(ctx.signal, options?.signal);
      const target = resolveSettingsTarget(conn, combinedSignal);
      if (!options?.silent) {
        updateGuiState((draft) => {
          draft.settingsLoading = true;
          draft.settingsError = undefined;
        });
      }
      try {
        const raw = await target.client.rpc(AgyRpc).getSettings({}, target.options);
        if (combinedSignal?.aborted || ctx.signal.aborted)
          return;
        const parsed = parseSettingsSnapshot(raw);
        if (!parsed) {
          if (!options?.silent) {
            updateGuiState((draft) => {
              draft.settingsError = "Received an invalid settings response from the Antigravity server.";
            });
          }
          return;
        }
        applySettingsSnapshot(parsed);
        return parsed;
      } catch (err) {
        if (combinedSignal?.aborted || ctx.signal.aborted)
          return;
        if (!options?.silent) {
          const message = formatSettingsError(err);
          updateGuiState((draft) => {
            draft.settingsError = message;
          });
        }
        return;
      } finally {
        if (!options?.silent && !ctx.signal.aborted) {
          updateGuiState((draft) => {
            draft.settingsLoading = false;
          });
        }
      }
    }
    async function commitSettings(request) {
      if (ctx.signal.aborted || guiState.settingsSaving)
        return false;
      if ("reset" in request) {
        const confirmed = await ctx.dialogs.confirm({
          title: "Reset Antigravity settings?",
          description: "This clears all saved settings and reverts to built-in defaults.",
          confirm: "Reset all settings",
          cancel: "Cancel",
          danger: true
        });
        if (ctx.signal.aborted || !confirmed)
          return false;
      }
      const target = resolveSettingsTarget(undefined, ctx.signal);
      const rpc = target.client.rpc(AgyRpc);
      updateGuiState((draft) => {
        draft.settingsSaving = true;
        draft.settingsError = undefined;
      });
      try {
        const raw = "reset" in request ? await rpc.resetSettings({}, target.options) : await rpc.updateSettings(request.patch, target.options);
        if (ctx.signal.aborted)
          return false;
        const parsed = parseSettingsChangedEvent(raw);
        if (!parsed) {
          throw new Error("Received an invalid settings response from the Antigravity server.");
        }
        applySettingsSnapshot(parsed, {
          requiresRefresh: parsed.requiresRefresh,
          clearTokenDraft: "reset" in request ? true : request.clearTokenDraft,
          clearPortDraft: "reset" in request ? true : request.clearPortDraft
        });
        if ("reset" in request) {
          ctx.toast.show({
            title: "Antigravity Settings Reset",
            description: parsed.requiresRefresh ? "Saved settings cleared. Run /agy-refresh in active sessions to apply bridge and MCP changes." : "All saved settings were reset.",
            variant: "success"
          });
        } else if (parsed.requiresRefresh) {
          ctx.toast.show({
            title: "Antigravity Settings",
            description: "Saved. Changes apply to new ACP sessions — run /agy-refresh in active sessions.",
            variant: "default"
          });
        } else if (request.successMessage) {
          ctx.toast.show({
            title: "Antigravity Settings",
            description: request.successMessage,
            variant: "success"
          });
        }
        return true;
      } catch (err) {
        if (ctx.signal.aborted)
          return false;
        const message = formatSettingsError(err);
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        ctx.toast.show({
          title: "Antigravity Settings",
          description: message,
          variant: "error"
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
    async function saveQuotaBridgeToken() {
      const validation = validateQuotaBridgeTokenInput(guiState.tokenDraft);
      if ("message" in validation) {
        const message = validation.message;
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        return;
      }
      await commitSettings({
        patch: { quotaBridge: { token: validation.token } },
        clearTokenDraft: true,
        successMessage: "Quota bridge token saved."
      });
    }
    async function clearQuotaBridgeToken() {
      await commitSettings({
        patch: { quotaBridge: { token: null } },
        clearTokenDraft: true,
        successMessage: "Quota bridge token cleared."
      });
    }
    async function saveQuotaBridgePort() {
      const validation = validateQuotaBridgePortInput(currentPortDraft());
      if ("message" in validation) {
        const message = validation.message;
        updateGuiState((draft) => {
          draft.settingsError = message;
        });
        return;
      }
      await commitSettings({
        patch: { quotaBridge: { port: validation.port } },
        clearPortDraft: true,
        successMessage: validation.port === null ? "Quota bridge port set to Auto." : "Quota bridge port saved."
      });
    }
    async function copyToClipboard(text, title) {
      try {
        await ctx.system.copy(text);
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title,
          description: "Copied to clipboard.",
          variant: "success"
        });
      } catch (err) {
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error"
        });
      }
    }
    function openModal(options) {
      const ui = ctx.ui;
      ctx.dialogs.open((dialog) => import_solid_js.createComponent(ui.Dialog, {
        title: options.title,
        size: options.size,
        get children() {
          return options.renderBody();
        },
        get footer() {
          return [
            import_solid_js.createComponent(ui.Button, {
              variant: "neutral",
              icon: "copy",
              onClick: () => {
                copyToClipboard(options.copyText, options.title);
              },
              children: "Copy"
            }),
            import_solid_js.createComponent(ui.Button, {
              variant: "contrast",
              autofocus: true,
              onClick: () => dialog.close(),
              children: "Close"
            })
          ];
        }
      }));
    }
    async function runStatus(verbose = false, targetSession) {
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const raw = await target.client.rpc(AgyRpc).status({
          ...target.sessionID ? { sessionID: target.sessionID } : {},
          ...verbose ? { verbose: true } : {}
        }, target.options);
        if (ctx.signal.aborted)
          return;
        const res = parseStatusResponse(raw);
        if (res.block) {
          applyServerBlock(target.serverId, res.block);
        }
        const markdown = res.markdown ?? res.summary;
        openModal({
          title,
          size: verbose ? "x-large" : "large",
          copyText: markdown,
          renderBody: () => import_solid_js.createComponent(ctx.ui.Markdown, { text: markdown })
        });
      } catch (err) {
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error"
        });
      }
    }
    async function runQuota(targetSession) {
      const title = "Antigravity Quota";
      const target = resolveTarget(targetSession, ctx.signal);
      const seq = quotaSeq.next();
      try {
        const raw = await target.client.rpc(AgyRpc).quota({}, target.options);
        if (ctx.signal.aborted)
          return;
        const res = parseQuotaResponse(raw);
        const now = Date.now();
        if (quotaSeq.isLatest(seq)) {
          applyServerQuota(target.serverId, res.entries, now, "manual");
        }
        const formatted = formatQuotaDialogMessage(res.entries, res.text);
        openModal({
          title,
          size: "large",
          copyText: formatted,
          renderBody: () => import_solid_js.createComponent(ctx.ui.Code, { content: formatted, language: "text" })
        });
      } catch (err) {
        if (ctx.signal.aborted)
          return;
        if (quotaSeq.isLatest(seq)) {
          applyServerError(target.serverId, err);
        }
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error"
        });
      }
    }
    async function runRefresh(targetSession) {
      const title = "Antigravity: Refresh ACP session";
      const target = resolveTarget(targetSession, ctx.signal);
      if (!target.sessionID) {
        ctx.toast.show({
          title,
          description: "Open a session first to refresh its Antigravity ACP session.",
          icon: "warning",
          variant: "default"
        });
        return;
      }
      try {
        await target.client.rpc(AgyRpc).reset({ sessionID: target.sessionID }, target.options);
        if (ctx.signal.aborted)
          return;
        updateGuiState((draft) => {
          draft.settingsNeedsRefresh = false;
        });
        ctx.toast.show({
          title: "Antigravity ACP session refreshed",
          description: "Your OpenCode chat history is preserved; the next message will start a fresh ACP session with recent chat context carried over (up to 64 KB).",
          variant: "success"
        });
      } catch (err) {
        if (ctx.signal.aborted)
          return;
        ctx.toast.show({
          title,
          description: formatRpcError(err),
          variant: "error"
        });
      }
    }
    async function runCheckForUpdates(options) {
      const target = resolveTarget(options.session, ctx.signal);
      const locationInput = target.directory ? { location: { directory: target.directory } } : undefined;
      const reqOptions = ctx.signal ? { signal: ctx.signal } : undefined;
      await runAgyUpdateFlow({
        isAborted: () => ctx.signal.aborted,
        getStatus: () => updateStatus,
        setStatus: (status) => setUpdateStatus(status),
        setUpdateAvailable: (available) => {
          updateGuiState((draft) => {
            draft.updateAvailable = available;
          });
        },
        listPlugins: () => target.client.plugin.list(locationInput, reqOptions),
        checkPlugin: (pluginTarget) => target.client.plugin.check({
          ...locationInput ?? {},
          target: pluginTarget
        }, reqOptions),
        updatePlugin: (pluginTarget) => target.client.plugin.update({
          ...locationInput ?? {},
          targets: [pluginTarget]
        }, reqOptions),
        recordLastCheckedAt: (nowMs) => setUpdatePrefs({ lastCheckedAt: nowMs }),
        showInfo: (description) => {
          ctx.toast.show({
            title: "Antigravity Updates",
            description,
            variant: "default"
          });
        },
        showAutoUpdateAvailable: (version) => {
          ctx.toast.show({
            title: "Antigravity Update Available",
            description: formatUpdateAvailableMessage(version),
            variant: "default",
            duration: 1e4,
            actions: [
              {
                label: "Install update",
                run: () => {
                  runCheckForUpdates({ manual: true, session: options.session });
                }
              }
            ]
          });
        },
        confirmInstall: (version) => ctx.dialogs.confirm({
          title: "Antigravity Update Available",
          description: `${formatUpdateAvailableMessage(version)} OpenCode will download the update and reload the plugin.`,
          confirm: "Install update",
          cancel: "Later"
        }),
        showUpdating: () => {
          const loadingToast = ctx.toast.show({
            title: "Updating opencode-agy-client",
            description: "Downloading and installing update...",
            variant: "loading",
            persistent: true
          });
          return () => loadingToast.dismiss();
        },
        showUpdated: () => {
          ctx.toast.show({
            title: "Antigravity Updated",
            description: "opencode-agy-client updated. Reload or restart OpenCode Desktop if needed for GUI changes.",
            variant: "success"
          });
        },
        showError: (description) => {
          ctx.toast.show({
            title: "Antigravity Updates",
            description,
            variant: "error"
          });
        }
      }, { manual: options.manual });
    }
    function toggleAutoUpdateCheck() {
      const next = !getUpdatePrefs().autoCheck;
      setUpdatePrefs({ autoCheck: next });
      ctx.toast.show({
        title: "Antigravity Updates",
        description: next ? "Automatic update checks enabled (checks every 24h)." : "Automatic update checks disabled.",
        variant: "default"
      });
      const target = resolveSettingsTarget(undefined, ctx.signal);
      target.client.rpc(AgyRpc).updateSettings({ updates: { autoCheck: next } }, target.options).then((raw) => {
        if (ctx.signal.aborted)
          return;
        const parsed = parseSettingsChangedEvent(raw);
        if (parsed)
          applySettingsSnapshot(parsed);
      }).catch(() => {});
    }
    stopActiveSettingsSubscription = keyedConnection(() => resolveGuiSettingsServerConnection(ctx.sessions.current(), ctx.servers, ctx.client), (conn, subController) => {
      stopSettingsSubscription();
      activeSettingsConnection = conn;
      const unsubscribeSettings = subscribeAgyRpcEvents(conn.data, {
        onSettingsChanged: (event) => {
          if (subController.signal.aborted)
            return;
          applySettingsSnapshot(event, {
            requiresRefresh: event.requiresRefresh
          });
        },
        onStateChanged: (block) => {
          if (subController.signal.aborted)
            return;
          const transition = nextBlockAlertState({ block: guiState.blocks?.[conn.serverId], alert: guiState.alerts?.[conn.serverId] }, { kind: "state_changed", block });
          applyServerBlock(conn.serverId, block);
          if (transition.notice) {
            ctx.toast.show({
              title: transition.notice.title,
              description: transition.notice.message,
              variant: transition.notice.transition === "blocked" ? block.kind === "tos_disabled" ? "error" : "default" : "success"
            });
          }
          if (transition.resumed && isQuotaPillEnabled()) {
            bumpRefreshTick();
          }
        },
        onSessionReset: (payload) => {
          if (subController.signal.aborted)
            return;
          const resetServerId = serverIdForSessionID(payload.sessionID) ?? conn.serverId;
          clearServerQuotaState(resetServerId);
          if (resetServerId === conn.serverId)
            bumpRefreshTick();
          ctx.toast.show({
            title: "Antigravity",
            description: SESSION_RESET_TOAST_MESSAGE,
            variant: "default"
          });
        }
      });
      const unsubscribeReconnect = subscribeServerReconnect(conn.data, () => {
        if (subController.signal.aborted)
          return;
        fetchSettings(conn, { silent: true, signal: subController.signal });
      });
      fetchSettings(conn, { silent: true, signal: subController.signal });
      return () => {
        unsubscribeSettings();
        unsubscribeReconnect();
      };
    });
    const COMMAND_RUNNERS = {
      status: () => runStatus(false),
      "status.verbose": () => runStatus(true),
      quota: () => runQuota(),
      refresh: () => runRefresh(),
      "update.check": () => runCheckForUpdates({ manual: true }),
      "update.auto": () => toggleAutoUpdateCheck()
    };
    const commandTable = AGY_COMMAND_DESCRIPTORS.map((descriptor) => ({
      id: descriptor.id,
      get title() {
        if (descriptor.id !== "update.auto")
          return descriptor.title;
        return getUpdatePrefs().autoCheck ? AUTO_UPDATE_COMMAND_TITLES.on : AUTO_UPDATE_COMMAND_TITLES.off;
      },
      description: descriptor.description,
      keywords: descriptor.keywords,
      section: descriptor.section,
      run: COMMAND_RUNNERS[descriptor.id]
    }));
    for (const command of commandTable) {
      ctx.add(import_gui.Command, {
        ...command,
        group: "Antigravity",
        get title() {
          return command.title;
        },
        get enabled() {
          return isCommandsEnabled();
        }
      });
    }
    let lastQuotaRequest;
    function currentQuotaRequest() {
      if (!isQuotaPillEnabled())
        return;
      const session = activeAgySession();
      const conn = resolveGuiServerConnection(session, ctx.servers, ctx.client);
      if (!session || !conn)
        return;
      if (isBlockActive(guiState.blocks?.[conn.serverId], Date.now()))
        return;
      const next = resolveGuiQuotaRequest(conn.serverId, resolveGuiSessionDirectory(session), guiState.refreshTick);
      if (lastQuotaRequest && isSameGuiQuotaRequest(lastQuotaRequest, next))
        return lastQuotaRequest;
      lastQuotaRequest = next;
      return next;
    }
    const quotaFetch = import_gui.createLatest(currentQuotaRequest, async (request, signal) => {
      const liveServer = ctx.servers.get(request.serverId);
      if (liveServer && liveServer.connected !== true)
        return;
      const serverClient = liveServer?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
      const combinedSignal = combineAbortSignals(ctx.signal, signal);
      const options = buildGuiRpcOptions(request.directory, combinedSignal);
      const seq = quotaSeq.next();
      try {
        const res = parseQuotaResponse(await serverClient.rpc(AgyRpc).quota({}, options));
        if (combinedSignal?.aborted || !quotaSeq.isLatest(seq))
          return;
        const now = Date.now();
        lastQuotaFetchByServer.set(request.serverId, now);
        updateGuiState((draft) => {
          draft.blocks ??= {};
          draft.alerts ??= {};
          delete draft.blocks[request.serverId];
          delete draft.alerts[request.serverId];
        });
        return {
          serverId: request.serverId,
          entries: res.entries.map((entry) => ({ ...entry })),
          updatedAt: now
        };
      } catch (err) {
        if (!combinedSignal?.aborted && quotaSeq.isLatest(seq)) {
          applyServerError(request.serverId, err);
        }
        throw err;
      }
    });
    stopActiveSubscription = keyedConnection(() => {
      if (!isQuotaPillEnabled())
        return;
      return resolveGuiServerConnection(activeAgySession(), ctx.servers, ctx.client);
    }, (conn, subController) => {
      stopSubscription();
      const syncServerAfterReconnect = (skipDebounce = false) => {
        if (subController.signal.aborted)
          return;
        if (!skipDebounce) {
          const lastFetch = lastQuotaFetchByServer.get(conn.serverId) ?? 0;
          if (lastFetch > 0 && Date.now() - lastFetch < RECONNECT_DEBOUNCE_MS)
            return;
        }
        (async () => {
          const statusRaw = await conn.client.rpc(AgyRpc).status({}, { signal: subController.signal }).catch(() => {
            return;
          });
          if (subController.signal.aborted)
            return;
          const block = parseStatusResponse(statusRaw).block;
          if (block) {
            applyServerBlock(conn.serverId, block);
            if (isBlockActive(block, Date.now()))
              return;
          }
          bumpRefreshTick();
        })();
      };
      const previousClient = lastClientByServer.get(conn.serverId);
      lastClientByServer.set(conn.serverId, conn.client);
      if (previousClient !== undefined && previousClient !== conn.client) {
        syncServerAfterReconnect(true);
      }
      const unsubscribeRpc = subscribeAgyRpcEvents(conn.data, {
        onQuotaUpdated: (payload) => {
          if (subController.signal.aborted)
            return;
          quotaSeq.next();
          applyServerQuota(conn.serverId, payload.entries, payload.updatedAt, "pushed");
        }
      });
      const unsubscribeReconnect = subscribeServerReconnect(conn.data, () => {
        syncServerAfterReconnect(false);
      });
      const timer = setInterval(() => {
        if (subController.signal.aborted)
          return;
        const live = ctx.servers.get(conn.serverId);
        if (live && live.connected !== true)
          return;
        if (isBlockActive(guiState.blocks?.[conn.serverId], Date.now()))
          return;
        bumpRefreshTick();
      }, QUOTA_REFRESH_INTERVAL_MS);
      return () => {
        clearInterval(timer);
        unsubscribeRpc();
        unsubscribeReconnect();
      };
    });
    ctx.add(import_gui.ComposerPill, {
      id: "quota",
      show(input) {
        if (!isQuotaPillEnabled())
          return;
        const model = input.screen.composer.model();
        if (model?.providerID !== GUI_PROVIDER_ID)
          return;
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
          hasError: Boolean(alert) || isActiveServer && quotaFetch.error !== undefined,
          idleIcon: agyIcon,
          ...block ? { block } : {},
          ...alert ? { alert } : {},
          updateAvailable: Boolean(guiState.updateAvailable),
          nowMs: now,
          actions: {
            showStatus: () => {
              runStatus(false, session);
            },
            showVerboseStatus: () => {
              runStatus(true, session);
            },
            showQuota: () => {
              runQuota(session);
            },
            refreshSession: () => {
              runRefresh(session);
            },
            checkForUpdates: () => {
              runCheckForUpdates({ manual: true, session });
            }
          }
        });
      }
    });
    function rowDescription(description) {
      return typeof description === "function" ? description() : description;
    }
    function switchRow(options) {
      const ui = ctx.ui;
      return import_solid_js.createComponent(ui.SettingsRow, {
        id: options.id,
        title: options.title,
        get description() {
          return rowDescription(options.description);
        },
        get children() {
          return import_solid_js.createComponent(ui.Switch, {
            label: options.label,
            hideLabel: true,
            get checked() {
              return options.checked();
            },
            get disabled() {
              return options.disabled();
            },
            onChange: options.onChange
          });
        }
      });
    }
    function selectRow(options) {
      const ui = ctx.ui;
      return import_solid_js.createComponent(ui.SettingsRow, {
        id: options.id,
        title: options.title,
        get description() {
          return rowDescription(options.description);
        },
        get children() {
          return import_solid_js.createComponent(ui.Select, {
            label: options.label,
            options: options.options,
            get value() {
              return options.value();
            },
            get disabled() {
              return options.disabled();
            },
            onChange: options.onChange
          });
        }
      });
    }
    function section(options) {
      const ui = ctx.ui;
      return import_solid_js.createComponent(ui.SettingsSection, {
        title: options.title,
        ...options.footer !== undefined ? { footer: options.footer } : {},
        get children() {
          return options.children();
        }
      });
    }
    function infoRow(options) {
      const ui = ctx.ui;
      const renderChildren = options.children;
      return import_solid_js.createComponent(ui.SettingsRow, {
        ...options.id !== undefined ? { id: options.id } : {},
        title: options.title,
        ...options.description !== undefined ? {
          get description() {
            return rowDescription(options.description);
          }
        } : {},
        ...renderChildren ? {
          get children() {
            return renderChildren();
          }
        } : {}
      });
    }
    function renderMcpServerRow(row, scope, onChangeMode) {
      const ui = ctx.ui;
      const scopeLabel = scope === "codeMode" ? "Code Mode" : "ACP MCP forwarding";
      return infoRow({
        title: row.name,
        description: row.description,
        children: () => {
          if (!row.available) {
            return import_solid_js.createComponent(ui.Button, {
              variant: "ghost",
              size: "small",
              icon: "trash",
              get disabled() {
                return guiState.settingsSaving;
              },
              onClick: () => onChangeMode(row.name, "default"),
              children: "Remove"
            });
          }
          return import_solid_js.createComponent(ui.Select, {
            label: `${row.name} (${scopeLabel})`,
            options: MCP_ACCESS_SELECT_OPTIONS,
            value: row.mode,
            get disabled() {
              return guiState.settingsSaving || !row.eligible && row.mode === "default";
            },
            onChange: (nextMode) => onChangeMode(row.name, nextMode)
          });
        }
      });
    }
    ctx.add(import_gui.SettingsPage, {
      id: AGY_SETTINGS_PAGE_ID,
      title: "Antigravity",
      icon: agyIcon,
      entries: AGY_SETTINGS_SEARCH_ENTRIES,
      render() {
        const ui = ctx.ui;
        if (!guiState.settingsSnapshot && !guiState.settingsLoading) {
          fetchSettings(undefined, { silent: false });
        }
        const portValidationMessage = () => {
          const draft = currentPortDraft();
          if (!draft.trim())
            return "";
          const validation = validateQuotaBridgePortInput(draft);
          return "message" in validation ? validation.message : "";
        };
        const tokenValidationMessage = () => {
          const draft = guiState.tokenDraft;
          if (!draft.trim())
            return "";
          const validation = validateQuotaBridgeTokenInput(draft);
          return "message" in validation ? validation.message : "";
        };
        const renderQuotaBridgeValidation = (message) => import_solid_js.createComponent((props) => {
          const text = props.message().trim();
          return text ? infoRow({ title: text }) : [];
        }, { message });
        return import_solid_js.createComponent(ui.SettingsLayout, {
          title: "Antigravity",
          description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings. Saved settings take precedence over built-in defaults.",
          actions: [
            import_solid_js.createComponent(ui.Button, {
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
                fetchSettings(undefined, { silent: false });
              },
              children: "Refresh"
            }),
            import_solid_js.createComponent(ui.Button, {
              variant: "danger",
              size: "small",
              icon: "reset",
              get disabled() {
                return guiState.settingsSaving || countSettingsOverrides(guiState.settingsSnapshot?.overrides) === 0;
              },
              onClick: () => {
                commitSettings({ reset: true });
              },
              children: "Reset all"
            })
          ],
          get children() {
            const snapshot = guiState.settingsSnapshot;
            if (!snapshot) {
              if (guiState.settingsError) {
                return section({
                  title: "Status",
                  children: () => infoRow({
                    title: "Unable to load Antigravity settings",
                    description: guiState.settingsError,
                    children: () => import_solid_js.createComponent(ui.Button, {
                      variant: "neutral",
                      icon: "refresh",
                      onClick: () => {
                        fetchSettings(undefined, { silent: false });
                      },
                      children: "Retry"
                    })
                  })
                });
              }
              return section({
                title: "Status",
                children: () => infoRow({
                  title: "Loading Antigravity settings…",
                  description: "Loading Antigravity settings and available MCP servers.",
                  children: () => import_solid_js.createComponent(ui.Loader, { size: "small" })
                })
              });
            }
            const effective = snapshot.effective;
            const overrides = snapshot.overrides;
            const tokenInfo = snapshot.quotaBridgeToken;
            const portInfo = snapshot.quotaBridgePort;
            const overrideCount = countSettingsOverrides(overrides);
            const codeModeRows = buildMcpServerRows(snapshot.availableMcpServers, effective.codeMode.mcpAllow, effective.codeMode.mcpDeny, "codeMode");
            const mcpForwardRows = buildMcpServerRows(snapshot.availableMcpServers, effective.mcpForward.allow, effective.mcpForward.deny, "mcpForward");
            const sections = [];
            if (guiState.settingsError || guiState.settingsNeedsRefresh || snapshot.legacyOptionsNotice) {
              sections.push(section({
                title: "Notice",
                children: () => {
                  const noticeRows = [];
                  if (snapshot.legacyOptionsNotice) {
                    noticeRows.push(infoRow({
                      title: "Old opencode.json(c) options",
                      description: snapshot.legacyOptionsNotice
                    }));
                  }
                  if (guiState.settingsError) {
                    noticeRows.push(infoRow({
                      title: "Settings error",
                      description: guiState.settingsError
                    }));
                  }
                  if (guiState.settingsNeedsRefresh) {
                    const activeSession = ctx.sessions.current();
                    noticeRows.push(infoRow({
                      title: "Active ACP sessions need refresh",
                      description: "Bridge, MCP, or authentication settings changed. New ACP sessions pick them up automatically; run /agy-refresh for active sessions.",
                      children: () => activeSession ? import_solid_js.createComponent(ui.Button, {
                        variant: "contrast",
                        size: "small",
                        icon: "refresh",
                        onClick: () => {
                          runRefresh(activeSession);
                        },
                        children: "Refresh active session"
                      }) : undefined
                    }));
                  }
                  return noticeRows;
                }
              }));
            }
            sections.push(section({
              title: "Desktop & TUI",
              footer: "UI changes apply immediately without restarting active sessions.",
              children: () => [
                switchRow({
                  id: "agy-gui-quota-pill",
                  title: "Desktop quota pill",
                  description: "Show the Antigravity quota and status pill above the composer in OpenCode Desktop.",
                  label: "Desktop quota pill",
                  checked: () => effective.gui.quotaPill,
                  disabled: () => guiState.settingsSaving,
                  onChange: (checked) => {
                    commitSettings({ patch: { gui: { quotaPill: checked } } });
                  }
                }),
                switchRow({
                  id: "agy-gui-commands",
                  title: "Desktop command palette actions",
                  description: "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette.",
                  label: "Desktop command palette actions",
                  checked: () => effective.gui.commands,
                  disabled: () => guiState.settingsSaving,
                  onChange: (checked) => {
                    commitSettings({ patch: { gui: { commands: checked } } });
                  }
                }),
                selectRow({
                  id: "agy-tui-quota-indicator",
                  title: "TUI quota badge",
                  description: "Show the Antigravity quota badge in the TUI prompt footer (Auto hides when opencode-quota is active).",
                  label: "TUI quota badge",
                  options: TUI_QUOTA_INDICATOR_SELECT_OPTIONS2,
                  value: () => quotaIndicatorToSelectValue(effective.tui.quotaIndicator),
                  disabled: () => guiState.settingsSaving,
                  onChange: (nextValue) => {
                    commitSettings({
                      patch: { tui: { quotaIndicator: selectValueToQuotaIndicator(nextValue) } }
                    });
                  }
                }),
                switchRow({
                  id: "agy-tui-sidebar",
                  title: "TUI sidebar quota panel",
                  description: "Show Antigravity quota groups and alerts in the TUI sidebar.",
                  label: "TUI sidebar quota panel",
                  checked: () => effective.tui.sidebar,
                  disabled: () => guiState.settingsSaving,
                  onChange: (checked) => {
                    commitSettings({ patch: { tui: { sidebar: checked } } });
                  }
                }),
                switchRow({
                  id: "agy-tui-commands",
                  title: "TUI command palette actions",
                  description: "Register Antigravity commands in the TUI command palette.",
                  label: "TUI command palette actions",
                  checked: () => effective.tui.commands,
                  disabled: () => guiState.settingsSaving,
                  onChange: (checked) => {
                    commitSettings({ patch: { tui: { commands: checked } } });
                  }
                })
              ]
            }));
            sections.push(section({
              title: "Updates",
              children: () => [
                switchRow({
                  id: "agy-updates-auto-check",
                  title: "Automatic update checks",
                  description: "Check for opencode-agy-client npm package updates every 24 hours.",
                  label: "Automatic update checks",
                  checked: () => effective.updates.autoCheck,
                  disabled: () => guiState.settingsSaving,
                  onChange: (checked) => {
                    commitSettings({ patch: { updates: { autoCheck: checked } } });
                  }
                }),
                infoRow({
                  id: "agy-updates-check-now",
                  title: "Check for updates",
                  description: () => guiState.updateAvailable ? "An opencode-agy-client update is available to install." : "Check npm for a newer opencode-agy-client release and install if available.",
                  children: () => import_solid_js.createComponent(ui.Button, {
                    variant: guiState.updateAvailable ? "contrast" : "neutral",
                    size: "small",
                    icon: "download",
                    busy: guiState.updateStatus !== "idle",
                    onClick: () => {
                      runCheckForUpdates({ manual: true });
                    },
                    children: guiState.updateAvailable ? "Install update" : "Check for updates"
                  })
                })
              ]
            }));
            sections.push(section({
              title: "Bridges & Authentication",
              footer: "Bridge and authentication changes apply to new ACP sessions. Run /agy-refresh for active sessions.",
              children: () => [
                switchRow({
                  id: "agy-bridge-code-mode",
                  title: "Code Mode bridge",
                  description: "Expose the read-only Code Mode MCP server (code) to Antigravity sessions.",
                  label: "Code Mode bridge",
                  checked: () => effective.codeMode.enabled,
                  disabled: () => guiState.settingsSaving,
                  onChange: (checked) => {
                    commitSettings({ patch: { codeMode: { enabled: checked } } });
                  }
                }),
                switchRow({
                  id: "agy-bridge-skills",
                  title: "Skills bridge",
                  description: "Expose the read-only opencode-skill MCP server for OpenCode skills.",
                  label: "Skills bridge",
                  checked: () => effective.skills,
                  disabled: () => guiState.settingsSaving,
                  onChange: (checked) => {
                    commitSettings({ patch: { skills: checked } });
                  }
                }),
                switchRow({
                  id: "agy-bridge-worktrees",
                  title: "Worktrees bridge",
                  description: "Expose the opencode-worktree MCP server for git worktree management.",
                  label: "Worktrees bridge",
                  checked: () => effective.worktrees,
                  disabled: () => guiState.settingsSaving,
                  onChange: (checked) => {
                    commitSettings({ patch: { worktrees: checked } });
                  }
                }),
                selectRow({
                  id: "agy-bridge-auth-method",
                  title: "Fallback authentication method",
                  description: "Authentication method passed to agy acp when no explicit account login is configured.",
                  label: "Fallback authentication method",
                  options: AUTH_METHOD_SELECT_OPTIONS2,
                  value: () => effective.authMethod,
                  disabled: () => guiState.settingsSaving,
                  onChange: (nextAuth) => {
                    commitSettings({ patch: { authMethod: nextAuth } });
                  }
                })
              ]
            }));
            sections.push(section({
              title: "Code Mode MCP Access",
              footer: "Allowlisted read-only OpenCode MCP servers are proxied inside Code Mode. Changes apply to new ACP sessions (run /agy-refresh for active sessions).",
              children: () => {
                if (codeModeRows.length === 0) {
                  return infoRow({
                    id: "agy-codemode-mcp",
                    title: "No OpenCode MCP servers detected",
                    description: "Add MCP servers in opencode.jsonc to allowlist or denylist them for Code Mode."
                  });
                }
                return [
                  infoRow({
                    id: "agy-codemode-mcp",
                    title: "Code Mode MCP allowlist & denylist",
                    description: "Select Allow, Deny, or Default for each OpenCode MCP server."
                  }),
                  ...codeModeRows.map((row) => renderMcpServerRow(row, "codeMode", (serverName, mode) => {
                    const updated = applyMcpServerMode(effective.codeMode.mcpAllow, effective.codeMode.mcpDeny, serverName, mode);
                    commitSettings({
                      patch: {
                        codeMode: {
                          mcpAllow: updated.allow,
                          mcpDeny: updated.deny
                        }
                      }
                    });
                  }))
                ];
              }
            }));
            sections.push(section({
              title: "ACP MCP Forwarding",
              footer: "Forwarded MCP servers are passed directly to agy acp sessions. Changes apply to new ACP sessions (run /agy-refresh for active sessions).",
              children: () => {
                const rows = [
                  switchRow({
                    id: "agy-mcp-forward-enabled",
                    title: "Enable MCP forwarding",
                    description: "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions.",
                    label: "Enable MCP forwarding",
                    checked: () => effective.mcpForward.enabled,
                    disabled: () => guiState.settingsSaving,
                    onChange: (checked) => {
                      commitSettings({ patch: { mcpForward: { enabled: checked } } });
                    }
                  })
                ];
                if (mcpForwardRows.length === 0) {
                  rows.push(infoRow({
                    title: "No OpenCode MCP servers detected",
                    description: "Add MCP servers in opencode.jsonc to configure forwarding allow/deny lists."
                  }));
                } else {
                  for (const row of mcpForwardRows) {
                    rows.push(renderMcpServerRow(row, "mcpForward", (serverName, mode) => {
                      const updated = applyMcpServerMode(effective.mcpForward.allow, effective.mcpForward.deny, serverName, mode);
                      commitSettings({
                        patch: {
                          mcpForward: {
                            allow: updated.allow,
                            deny: updated.deny
                          }
                        }
                      });
                    }));
                  }
                }
                return rows;
              }
            }));
            sections.push(section({
              title: "Quota Bridge",
              footer: "Quota bridge changes apply immediately without restarting active sessions.",
              children: () => {
                const canClearToken = !tokenInfo.readOnly && (overrides.quotaBridge?.hasTokenOverride === true || tokenInfo.source === "storage");
                return [
                  switchRow({
                    id: "agy-quota-bridge-enabled",
                    title: "Enable local quota bridge",
                    description: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota.",
                    label: "Enable local quota bridge",
                    checked: () => effective.quotaBridge.enabled,
                    disabled: () => guiState.settingsSaving,
                    onChange: (checked) => {
                      commitSettings({
                        patch: { quotaBridge: { enabled: checked } },
                        successMessage: checked ? "Local quota bridge enabled." : "Local quota bridge disabled."
                      });
                    }
                  }),
                  infoRow({
                    id: "agy-quota-bridge-port",
                    title: "Quota bridge port",
                    description: () => formatQuotaBridgePortDescription(portInfo),
                    children: () => {
                      if (portInfo.readOnly) {
                        return import_solid_js.createComponent(ui.TextInput, {
                          label: "Quota bridge port",
                          value: "",
                          placeholder: portInfo.port > 0 ? String(portInfo.port) : "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT)",
                          disabled: true,
                          onInput: () => {}
                        });
                      }
                      return [
                        import_solid_js.createComponent(ui.TextInput, {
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
                            saveQuotaBridgePort();
                          }
                        }),
                        import_solid_js.createComponent(ui.Button, {
                          variant: "contrast",
                          size: "small",
                          get disabled() {
                            return guiState.settingsSaving || !validateQuotaBridgePortInput(currentPortDraft()).ok;
                          },
                          onClick: () => {
                            saveQuotaBridgePort();
                          },
                          children: "Save"
                        })
                      ];
                    }
                  }),
                  renderQuotaBridgeValidation(portValidationMessage),
                  infoRow({
                    id: "agy-quota-bridge-token",
                    title: "Quota bridge access token",
                    description: () => formatQuotaBridgeTokenDescription(tokenInfo),
                    children: () => {
                      if (tokenInfo.readOnly) {
                        return import_solid_js.createComponent(ui.TextInput, {
                          label: "Quota bridge access token",
                          type: "password",
                          value: "",
                          placeholder: tokenInfo.masked ?? "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)",
                          disabled: true,
                          onInput: () => {}
                        });
                      }
                      const controls = [
                        import_solid_js.createComponent(ui.TextInput, {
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
                            saveQuotaBridgeToken();
                          }
                        }),
                        import_solid_js.createComponent(ui.Button, {
                          variant: "contrast",
                          size: "small",
                          get disabled() {
                            return guiState.settingsSaving || !validateQuotaBridgeTokenInput(guiState.tokenDraft).ok;
                          },
                          onClick: () => {
                            saveQuotaBridgeToken();
                          },
                          children: "Save"
                        })
                      ];
                      if (canClearToken) {
                        controls.push(import_solid_js.createComponent(ui.Button, {
                          variant: "neutral",
                          size: "small",
                          get disabled() {
                            return guiState.settingsSaving;
                          },
                          onClick: () => {
                            clearQuotaBridgeToken();
                          },
                          children: "Clear"
                        }));
                      }
                      return controls;
                    }
                  }),
                  renderQuotaBridgeValidation(tokenValidationMessage)
                ];
              }
            }));
            sections.push(section({
              title: "Reset",
              children: () => infoRow({
                id: "agy-settings-reset",
                title: "Reset Antigravity settings",
                description: () => overrideCount > 0 ? `Clear ${overrideCount} saved setting${overrideCount === 1 ? "" : "s"} and revert to built-in defaults.` : "No saved settings; currently using built-in defaults.",
                children: () => import_solid_js.createComponent(ui.Button, {
                  variant: "danger",
                  size: "small",
                  icon: "reset",
                  disabled: guiState.settingsSaving || overrideCount === 0,
                  onClick: () => {
                    commitSettings({ reset: true });
                  },
                  children: "Reset all settings"
                })
              })
            }));
            return sections;
          }
        });
      }
    });
    if (shouldRunAutoUpdateCheck(getUpdatePrefs(), Date.now())) {
      cancelAutoUpdateCheck = scheduleAutoUpdateCheck({
        shouldCheck: () => shouldRunAutoUpdateCheck(getUpdatePrefs(), Date.now()),
        run: () => {
          runCheckForUpdates({ manual: false });
        },
        isDisposed: () => ctx.signal.aborted
      });
    }
    return () => {
      if (cancelAutoUpdateCheck !== undefined) {
        cancelAutoUpdateCheck();
        cancelAutoUpdateCheck = undefined;
      }
      updateGuiState((draft) => {
        draft.tokenDraft = "";
        draft.portDraft = "";
      });
      stopSettingsSubscription();
      stopSubscription();
    };
  }
});

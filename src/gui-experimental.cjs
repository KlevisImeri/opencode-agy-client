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
var BLOCK_KINDS = ["cooldown", "tos_disabled", "none"];
var AUTH_METHODS = ["", "oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"];
var TOKEN_SOURCES = ["env", "storage", "none"];
var PORT_SOURCES = ["env", "storage", "default"];
var SETTINGS_SECTIONS = ["tui", "gui", "updates", "codeMode", "skills", "worktrees", "quotaBridge", "authMethod", "mcpForward"];
var MCP_TYPES = ["local", "remote", "unknown"];
var MCP_STATUSES = ["connected", "pending", "disabled", "failed", "needs_auth", "unknown"];
var SETTINGS_ERROR_CODES = ["token_env_locked", "invalid_token", "port_env_locked", "invalid_port", "invalid_auth_method", "invalid_input", "storage_failed"];
var str = { type: "string" };
var num = { type: "number" };
var bool = { type: "boolean" };
var strArr = { type: "array", items: str };
var enu = (values) => ({ type: "string", enum: values });
var obj = (properties, required) => required ? { type: "object", properties, required, additionalProperties: false } : { type: "object", properties, additionalProperties: false };
var QUOTA_ENTRY_SCHEMA = obj({ name: str, percentRemaining: num, label: str, resetTimeIso: str }, ["name", "percentRemaining", "label"]);
var BLOCK_KIND_SCHEMA = enu(BLOCK_KINDS);
var BLOCK_STATE_SCHEMA = obj({ kind: BLOCK_KIND_SCHEMA, untilMs: num, message: str }, ["kind"]);
var QUOTA_INDICATOR_SCHEMA = { anyOf: [bool, enu(["auto"])] };
var QUOTA_BRIDGE_PORT_SCHEMA = { type: "number", minimum: 0, maximum: 65535 };
var AUTH_METHOD_SCHEMA = enu(AUTH_METHODS);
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
}, [...SETTINGS_SECTIONS]);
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
  quotaBridgeToken: obj({ configured: bool, source: enu(TOKEN_SOURCES), readOnly: bool, masked: str }, ["configured", "source", "readOnly"]),
  quotaBridgePort: obj({ port: QUOTA_BRIDGE_PORT_SCHEMA, source: enu(PORT_SOURCES), readOnly: bool }, ["port", "source", "readOnly"]),
  legacyOptionsNotice: str,
  availableMcpServers: {
    type: "array",
    items: obj({ name: str, type: enu(MCP_TYPES), status: enu(MCP_STATUSES), disabled: bool, codemode: bool, codeModeEligible: bool, forwardEligible: bool }, ["name", "type", "status", "codeModeEligible", "forwardEligible"])
  },
  updatedAt: num
};
var SETTINGS_SNAPSHOT_REQUIRED = ["effective", "overrides", "quotaBridgeToken", "quotaBridgePort", "availableMcpServers", "updatedAt"];
var SETTINGS_SNAPSHOT_SCHEMA = obj(SETTINGS_SNAPSHOT_PROPERTIES, SETTINGS_SNAPSHOT_REQUIRED);
var SETTINGS_MUTATION_RESULT_SCHEMA = obj({ ...SETTINGS_SNAPSHOT_PROPERTIES, requiresRefresh: bool, changedKeys: strArr }, [...SETTINGS_SNAPSHOT_REQUIRED, "requiresRefresh", "changedKeys"]);
var SETTINGS_ERROR_SCHEMA = obj({ message: str, code: enu(SETTINGS_ERROR_CODES) }, ["message"]);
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
        tui: obj({ enabled: bool, commands: bool, quotaIndicator: QUOTA_INDICATOR_SCHEMA, sidebar: bool }, ["enabled", "commands", "quotaIndicator"]),
        block: BLOCK_STATE_SCHEMA
      }, ["summary", "modelCount", "activeSessionCount", "apiKeyAuth"])
    },
    quota: {
      input: obj({}),
      output: obj({ text: str, entries: { type: "array", items: QUOTA_ENTRY_SCHEMA } }, ["text", "entries"]),
      errors: { quota_failed: obj({ message: str, kind: BLOCK_KIND_SCHEMA, untilMs: num }, ["message"]) }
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
      input: obj({ sections: { type: "array", items: enu(SETTINGS_SECTIONS) }, keys: strArr }),
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: { settings_error: SETTINGS_ERROR_SCHEMA }
    }
  },
  events: {
    quota_updated: { schema: obj({ count: num, text: str, entries: { type: "array", items: QUOTA_ENTRY_SCHEMA }, updatedAt: num }, ["count", "text", "entries", "updatedAt"]) },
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
var strArr2 = (v) => Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
var unwrapData = (raw, key) => !isRecord(raw) ? undefined : raw[key] === undefined && isRecord(raw.data) ? raw.data : raw;
var isBlockKind = (v) => v === "cooldown" || v === "tos_disabled" || v === "none";
var classifyAlertText = (raw) => TOS_DISABLED_PATTERN.test(raw) ? "tos_disabled" : COOLDOWN_PAUSE_PATTERN.test(raw) ? "cooldown" : "other";
function parseQuotaEntries(raw) {
  return Array.isArray(raw) ? raw.filter((i) => isRecord(i) && typeof i.name === "string" && typeof i.label === "string" && typeof i.percentRemaining === "number") : [];
}
function parseStatusResponse(raw) {
  const rec = isRecord(raw) ? raw : {};
  const markdown = typeof rec.markdown === "string" && rec.markdown.trim() ? rec.markdown : undefined;
  const block = parseBlockState(rec.block);
  return { summary: optStr(rec.summary) ?? "No Antigravity status summary returned.", ...markdown !== undefined ? { markdown } : {}, ...block !== undefined ? { block } : {} };
}
function parseQuotaResponse(raw) {
  const rec = isRecord(raw) ? raw : {};
  return { text: typeof rec.text === "string" ? rec.text : "", entries: parseQuotaEntries(rec.entries) };
}
function parseQuotaUpdatedEventData(raw, nowMs = Date.now()) {
  if (!isRecord(raw))
    return;
  const p = isRecord(raw.data) ? raw.data : raw;
  if (!Array.isArray(p.entries))
    return;
  const updatedAt = typeof p.updatedAt === "number" && Number.isFinite(p.updatedAt) && p.updatedAt > 0 ? p.updatedAt : nowMs;
  return { entries: parseQuotaEntries(p.entries), text: typeof p.text === "string" ? p.text : "", updatedAt };
}
function parseBlockState(raw) {
  if (!isRecord(raw))
    return;
  const p = !isBlockKind(raw.kind) && isRecord(raw.data) ? raw.data : raw;
  if (!isBlockKind(p.kind))
    return;
  const message = optStr(p.message);
  return { kind: p.kind, ...typeof p.untilMs === "number" ? { untilMs: p.untilMs } : {}, ...message !== undefined ? { message: normalizeSingleLine(message) } : {} };
}
function isBlockActive(block, nowMs = Date.now()) {
  if (!block || block.kind === "none")
    return false;
  if (block.kind === "tos_disabled")
    return true;
  return typeof block.untilMs === "number" && Number.isFinite(block.untilMs) ? nowMs < block.untilMs : true;
}
function formatBlockTransitionNotice(previous, next, nowMs = Date.now()) {
  const wasBlocked = isBlockActive(previous, nowMs), blocked = isBlockActive(next, nowMs);
  if (wasBlocked === blocked)
    return;
  return blocked ? {
    transition: "blocked",
    title: "Antigravity paused",
    message: next?.kind === "tos_disabled" ? "Antigravity access is disabled on this account for a Terms of Service violation." : "Antigravity quota is paused for a cooldown."
  } : { transition: "unblocked", title: "Antigravity resumed", message: "Antigravity quota requests are running again." };
}
function nextBlockAlertState(previous, event, nowMs = Date.now()) {
  const prevBlock = previous?.block, wasBlocked = isBlockActive(prevBlock, nowMs);
  let block = { kind: "none" }, alert = "", notice;
  if (event.kind === "state_changed") {
    block = event.block;
    alert = block.kind === "none" ? "" : block.message ?? "";
    notice = formatBlockTransitionNotice(prevBlock, block, nowMs);
  } else if ((event.kind === "session_reset" || event.kind === "quota_updated") && prevBlock?.kind === "tos_disabled") {
    block = prevBlock;
    alert = previous?.alert ?? block.message ?? "";
  }
  const isBlocked = isBlockActive(block, nowMs);
  return { block, alert, wasBlocked, isBlocked, resumed: wasBlocked && !isBlocked, ...notice ? { notice } : {} };
}
var SESSION_RESET_TOAST_MESSAGE = "ACP session reset.";
function parseSessionResetEvent(raw) {
  if (!isRecord(raw))
    return;
  const p = isRecord(raw.data) ? raw.data : raw;
  const sessionID = optStr(p.sessionID), directory = optStr(p.directory);
  return { ...sessionID !== undefined ? { sessionID } : {}, ...directory !== undefined ? { directory } : {} };
}
function extractBlockStateFromRpcError(err) {
  const message = formatRpcError(err);
  if (isRecord(err) && isRecord(err.data) && isBlockKind(err.data.kind) && err.data.kind !== "none") {
    const u = err.data.untilMs;
    return { kind: err.data.kind, ...typeof u === "number" && Number.isFinite(u) && u > 0 ? { untilMs: u } : {}, message };
  }
  const severity = classifyAlertText(message);
  return severity === "other" ? { kind: "none", message } : { kind: severity, message };
}
function formatDurationMinutes(m, sep = "") {
  if (m >= 1440)
    return `${Math.floor(m / 1440)}d${sep}${Math.floor(m % 1440 / 60)}h`;
  return m >= 60 ? `${Math.floor(m / 60)}h${sep}${m % 60}m` : `${m}m`;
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
    cur = cur.data;
  }
  return [];
}
function formatBadgeReset(entry, roundedPct, nowMs) {
  if (roundedPct >= 100)
    return "";
  const iso = optStr(entry.resetTimeIso), resetMs = iso ? Date.parse(iso) : Number.NaN;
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
function resolveQuotaWindow(entry) {
  const text = `${entry?.label ?? ""} ${entry?.name ?? ""}`;
  if (/\b5\s*h(?:our)?s?\b|five\s*hour/i.test(text))
    return { windowMs: 5 * 60 * 60 * 1000, windowLabel: "5h" };
  if (/\bweek(?:ly)?\b|\b7\s*d(?:ays?)?\b/i.test(text))
    return { windowMs: 7 * 24 * 60 * 60 * 1000, windowLabel: "7d" };
  return;
}
function describeQuotaPace(pct, entry, nowMs = Date.now()) {
  const label = (entry?.label || entry?.name || "Quota").trim() || "Quota";
  if (entry) {
    const win = resolveQuotaWindow(entry);
    const iso = optStr(entry.resetTimeIso);
    if (win && iso) {
      const resetMs = Date.parse(iso);
      if (Number.isFinite(resetMs)) {
        const remainingMs = resetMs - nowMs;
        if (remainingMs <= 0) {
          return { level: "ok", mode: "pace", expectedPct: 0, delta: pct, summary: "resetting", tooltip: `${label}: ${pct}% left, resetting now.` };
        }
        const clampedRemainingMs = Math.max(0, Math.min(win.windowMs, remainingMs));
        const elapsedMs = win.windowMs - clampedRemainingMs;
        const expectedPct = clampedRemainingMs / win.windowMs * 100;
        const delta = pct - expectedPct;
        const level = delta <= -25 && pct < 75 || pct <= 10 && delta < 0 ? "low" : delta <= -10 && pct < 85 || pct <= 15 && delta < 0 ? "warn" : "ok";
        const usedPct = Math.max(0, Math.min(100, 100 - pct));
        const resetText = formatDurationMinutes(Math.max(1, Math.floor(remainingMs / 60000)), " ");
        if (pct >= 100) {
          return { level, mode: "pace", expectedPct, delta, summary: "", tooltip: `${label}: 100% left.` };
        }
        if (pct <= 0) {
          return { level, mode: "pace", expectedPct, delta, summary: "empty", tooltip: `${label}: 0% left, resets in ${resetText}.` };
        }
        if (level === "ok") {
          if (usedPct > 0 && elapsedMs >= win.windowMs * 0.05) {
            const runwayMs = elapsedMs * (pct / usedPct);
            if (runwayMs < clampedRemainingMs) {
              const runwayMin = Math.max(1, Math.round(runwayMs / 60000));
              const runwayText = formatDurationMinutes(runwayMin, " ");
              return {
                level,
                mode: "pace",
                expectedPct,
                delta,
                summary: `steady pace (~${runwayText} left)`,
                tooltip: `${label}: ${pct}% left, resets in ${resetText} (steady pace, ~${runwayText} left).`
              };
            }
          }
          return {
            level,
            mode: "pace",
            expectedPct,
            delta,
            summary: "steady pace (lasts to reset)",
            tooltip: `${label}: ${pct}% left, resets in ${resetText} (steady pace, lasts to reset).`
          };
        }
        const paceTag = level === "low" ? "very fast pace" : "fast pace";
        if (usedPct > 0 && elapsedMs >= win.windowMs * 0.05) {
          const runwayMin = Math.max(1, Math.round(elapsedMs * (pct / usedPct) / 60000));
          const runwayText = formatDurationMinutes(runwayMin, " ");
          return {
            level,
            mode: "pace",
            expectedPct,
            delta,
            summary: `${paceTag} (~${runwayText} left)`,
            tooltip: `${label}: ${pct}% left, resets in ${resetText} (${paceTag}, ~${runwayText} left).`
          };
        }
        return {
          level,
          mode: "pace",
          expectedPct,
          delta,
          summary: `${paceTag} (${usedPct}% used early)`,
          tooltip: `${label}: ${pct}% left, resets in ${resetText} (${paceTag}, ${usedPct}% used early).`
        };
      }
    }
  }
  const level = pct <= 15 ? "low" : pct <= 35 ? "warn" : "ok";
  if (pct >= 100) {
    return { level, mode: "static", summary: "", tooltip: `${label}: 100% left.` };
  }
  if (pct <= 0) {
    return { level, mode: "static", summary: "empty", tooltip: `${label}: 0% left.` };
  }
  const tag = level === "low" ? "critically low" : level === "warn" ? "running low" : "healthy";
  return { level, mode: "static", summary: tag, tooltip: `${label}: ${pct}% left (${tag}).` };
}
function quotaLevel(pct, entry, nowMs = Date.now()) {
  return describeQuotaPace(pct, entry, nowMs).level;
}
var buildBarCells = (pct, cells) => {
  const n = Math.max(0, Math.min(cells, Math.round(pct / 100 * cells)));
  return { filled: "█".repeat(n), empty: "░".repeat(cells - n) };
};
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
  if (block?.kind === "tos_disabled")
    return { kind: "tos_disabled" };
  if (block?.kind === "cooldown")
    return isBlockActive(block, nowMs) ? { kind: "cooldown", ...block.untilMs !== undefined ? { untilMs: block.untilMs } : {} } : undefined;
  const raw = typeof alertInput.alert === "string" ? normalizeSingleLine(alertInput.alert) : "";
  const severity = raw ? classifyAlertText(raw) : "other";
  return severity === "other" ? undefined : { kind: severity };
}
function formatQuotaBadge(entries, modelID, nowMs = Date.now(), alertInput) {
  const active = resolveActiveBlockForBadge(alertInput, nowMs);
  if (active) {
    return active.kind === "tos_disabled" ? { prefix: "AGY", filled: "", empty: "", pctText: " disabled", resetText: "", level: "low", isAlert: true } : { prefix: "AGY", filled: "", empty: "", pctText: " paused", resetText: formatCompactCooldown(active.untilMs, nowMs), level: "warn", isAlert: true };
  }
  const lowest = normalizeQuotaEntries(selectModelEntries(Array.isArray(entries) ? entries : [], modelID)).reduce((best, cur) => !best || cur.remaining < best.remaining ? cur : best, undefined);
  return lowest ? { prefix: "AGY ", ...buildBarCells(lowest.pct, 5), pctText: ` ${lowest.pct}%`, resetText: formatBadgeReset(lowest.entry, lowest.pct, nowMs), level: quotaLevel(lowest.pct, lowest.entry, nowMs) } : undefined;
}
function formatResetCell(entry, roundedPct, nowMs, prefix = "resets in") {
  const iso = optStr(entry.resetTimeIso);
  if (!iso)
    return roundedPct >= 100 ? "full" : "";
  const resetMs = Date.parse(iso);
  if (!Number.isFinite(resetMs))
    return iso;
  const diffMin = Math.floor((resetMs - nowMs) / 60000);
  return diffMin <= 0 ? "resetting" : `${prefix} ${formatDurationMinutes(diffMin, " ")}`;
}
function formatQuotaDialogMessage(entries, fallbackText, nowMs = Date.now()) {
  const rows = normalizeQuotaEntries(entries).map((item) => {
    const { filled, empty } = buildBarCells(item.pct, 10);
    return { label: item.label, bar: `${filled}${empty}`, pct: `${item.pct}%`, reset: formatResetCell(item.entry, item.pct, nowMs), pace: describeQuotaPace(item.pct, item.entry, nowMs).summary };
  });
  if (rows.length === 0)
    return fallbackText?.trim() || "No Antigravity quota data available.";
  const width = Math.max(...rows.map((r) => r.label.length));
  const tableLines = rows.map((r) => `${r.label.padEnd(width)}  ${r.bar}  ${r.pct.padStart(4)}${r.reset ? `  ${r.reset}` : ""}${r.pace && r.pace !== r.reset ? `  ·  ${r.pace}` : ""}`);
  return tableLines.join(`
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
  const line = typeof rawAlert === "string" ? normalizeSingleLine(rawAlert) : "";
  return line ? { level: classifyAlertText(line) === "cooldown" ? "warn" : "low", text: truncateAlert(line) } : undefined;
}
function formatRpcError(err) {
  const raw = err instanceof Error && err.message.trim() ? err.message : typeof err === "string" ? err : isRecord(err) ? typeof err.message === "string" && err.message.trim() ? err.message : isRecord(err.data) && typeof err.data.message === "string" ? err.data.message : "" : "";
  return normalizeSingleLine(raw) || "Antigravity request failed.";
}
function createQuotaSequenceGuard() {
  let seq = 0;
  return { next: () => ++seq, isLatest: (candidate) => candidate > 0 && candidate === seq, invalidate: () => {
    seq += 1;
  }, current: () => seq };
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
function subscribeAgyRpcEvents(data, handlers) {
  if (!data)
    return () => {};
  let active = true;
  const cleanups = [];
  const disposeAll = () => {
    for (const c of cleanups) {
      try {
        c();
      } catch {}
    }
    cleanups.length = 0;
  };
  const bindings = [
    [AGY_RPC_EVENT_TYPES.quotaUpdated, handlers.onQuotaUpdated, (r) => parseQuotaUpdatedEventData(r)],
    [AGY_RPC_EVENT_TYPES.stateChanged, handlers.onStateChanged, (r) => parseBlockState(r)],
    [AGY_RPC_EVENT_TYPES.sessionReset, handlers.onSessionReset, (r) => parseSessionResetEvent(r)],
    [AGY_RPC_EVENT_TYPES.settingsChanged, handlers.onSettingsChanged, (r) => parseSettingsChangedEvent(r)]
  ];
  try {
    for (const [type, handler, parse] of bindings) {
      if (!handler)
        continue;
      const dispose = data.on(type, (evt) => {
        if (!active)
          return;
        const payload = parse(evt);
        if (payload !== undefined)
          handler(payload);
      });
      if (typeof dispose === "function")
        cleanups.push(dispose);
    }
  } catch (err) {
    active = false;
    disposeAll();
    throw err;
  }
  return () => {
    if (!active)
      return;
    active = false;
    disposeAll();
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
      return { kind: "package", target: s.target.trim(), ...version ? { version } : {}, outdated: s.outdated === true, updating: s.updating === true };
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
    if (options.manual)
      adapter.showInfo(st === "updating" ? "An opencode-agy-client update is already installing." : "An update check is already in progress.");
    return;
  }
  adapter.setStatus("checking");
  try {
    const install = findAgyPluginInstall(await adapter.listPlugins());
    if (adapter.isAborted())
      return;
    if (install.kind !== "package") {
      adapter.setUpdateAvailable?.(false);
      if (options.manual)
        adapter.showInfo(adapter.describeUnavailableInstall?.(install) ?? (install.kind === "local" ? formatLocalInstallMessage(install.path) : "opencode-agy-client is not loaded as an npm package."));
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
var SETTINGS_ERROR_CODES2 = /* @__PURE__ */ new Set([
  "token_env_locked",
  "invalid_token",
  "port_env_locked",
  "invalid_port",
  "invalid_auth_method",
  "invalid_input",
  "storage_failed"
]);
var AUTH_METHODS2 = new Set(["", "oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);
var QUOTA_BRIDGE_TOKEN_SOURCES = new Set(["env", "storage", "none"]);
var QUOTA_BRIDGE_PORT_SOURCES = new Set(["env", "storage", "default"]);
var MCP_SERVER_TYPES = new Set(["local", "remote", "unknown"]);
var MCP_SERVER_STATUSES = new Set(["connected", "pending", "disabled", "failed", "needs_auth", "unknown"]);
var isQuotaIndicatorSetting = (v) => typeof v === "boolean" || v === "auto";
var isAuthMethodSetting = (v) => typeof v === "string" && AUTH_METHODS2.has(v);
var isTokenSource = (v) => typeof v === "string" && QUOTA_BRIDGE_TOKEN_SOURCES.has(v);
var isPortSource = (v) => typeof v === "string" && QUOTA_BRIDGE_PORT_SOURCES.has(v);
function parseAvailableMcpServers(raw) {
  if (!Array.isArray(raw))
    return [];
  const out = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim())
      continue;
    if (typeof item.type !== "string" || !MCP_SERVER_TYPES.has(item.type))
      continue;
    if (typeof item.status !== "string" || !MCP_SERVER_STATUSES.has(item.status))
      continue;
    const codeModeEligible = item.codeModeEligible;
    if (codeModeEligible !== undefined && typeof codeModeEligible !== "boolean")
      continue;
    const forwardEligible = item.forwardEligible;
    if (forwardEligible !== undefined && typeof forwardEligible !== "boolean")
      continue;
    const disabled = item.disabled;
    if (disabled !== undefined && typeof disabled !== "boolean")
      continue;
    const codemode = item.codemode;
    if (codemode !== undefined && typeof codemode !== "boolean")
      continue;
    out.push({
      name: item.name,
      type: item.type,
      status: item.status,
      ...disabled !== undefined ? { disabled } : {},
      ...codemode !== undefined ? { codemode } : {},
      ...codeModeEligible !== undefined ? { codeModeEligible } : {},
      ...forwardEligible !== undefined ? { forwardEligible } : {}
    });
  }
  return out;
}
function parseEffectiveSettings(raw) {
  if (!isRecord(raw))
    return;
  const g = (k) => isRecord(raw[k]) ? raw[k] : {};
  const tui = g("tui"), gui = g("gui"), upd = g("updates"), cm = g("codeMode"), qb = g("quotaBridge"), mf = g("mcpForward");
  return {
    tui: { quotaIndicator: isQuotaIndicatorSetting(tui.quotaIndicator) ? tui.quotaIndicator : "auto", sidebar: tui.sidebar !== false, commands: tui.commands !== false },
    gui: { quotaPill: gui.quotaPill !== false, commands: gui.commands !== false },
    updates: { autoCheck: upd.autoCheck !== false },
    codeMode: { enabled: cm.enabled !== false, mcpAllow: strArr2(cm.mcpAllow), mcpDeny: strArr2(cm.mcpDeny) },
    skills: raw.skills !== false,
    worktrees: raw.worktrees !== false,
    quotaBridge: { enabled: qb.enabled !== false, port: typeof qb.port === "number" ? qb.port : 0 },
    authMethod: isAuthMethodSetting(raw.authMethod) ? raw.authMethod : "",
    mcpForward: { enabled: mf.enabled !== false, allow: strArr2(mf.allow), deny: strArr2(mf.deny) }
  };
}
function parseSettingsSnapshot(raw) {
  const payload = unwrapData(raw, "effective");
  const effective = payload ? parseEffectiveSettings(payload.effective) : undefined;
  if (!payload || !effective)
    return;
  const tRaw = isRecord(payload.quotaBridgeToken) ? payload.quotaBridgeToken : {}, pRaw = isRecord(payload.quotaBridgePort) ? payload.quotaBridgePort : {};
  const masked = optStr(tRaw.masked), legacy = optStr(payload.legacyOptionsNotice);
  return {
    effective,
    overrides: isRecord(payload.overrides) ? payload.overrides : {},
    quotaBridgeToken: { configured: tRaw.configured === true, source: isTokenSource(tRaw.source) ? tRaw.source : "none", readOnly: tRaw.readOnly === true, ...masked ? { masked } : {} },
    quotaBridgePort: { port: typeof pRaw.port === "number" ? pRaw.port : 0, source: isPortSource(pRaw.source) ? pRaw.source : "default", readOnly: pRaw.readOnly === true },
    ...legacy ? { legacyOptionsNotice: legacy } : {},
    availableMcpServers: parseAvailableMcpServers(payload.availableMcpServers),
    updatedAt: typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now()
  };
}
function parseSettingsChangedEvent(raw) {
  const payload = unwrapData(raw, "effective"), snapshot = payload ? parseSettingsSnapshot(payload) : undefined;
  return payload && snapshot ? { ...snapshot, requiresRefresh: payload.requiresRefresh === true, changedKeys: Array.isArray(payload.changedKeys) ? payload.changedKeys : [] } : undefined;
}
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
    entries.push({ name, available: true, eligible: scope === "codeMode" ? s.codeModeEligible : s.forwardEligible, allow: allowSet.has(name), deny: denySet.has(name), server: s });
  }
  for (const name of new Set([...allow, ...deny])) {
    if (!name.trim() || seen.has(name))
      continue;
    seen.add(name);
    entries.push({ name, available: false, eligible: false, allow: allowSet.has(name), deny: denySet.has(name) });
  }
  return entries;
}
var resolveQuotaBridgeTokenState = (info) => {
  const masked = info.masked || "••••••••";
  return info.readOnly ? { kind: "env", masked } : info.source === "storage" ? { kind: "stored", masked } : { kind: "auto" };
};
var resolveQuotaBridgePortState = (info) => info.readOnly ? "env" : info.source === "storage" ? "stored" : "auto";
function validateQuotaBridgePortInput(raw) {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "0")
    return { ok: true, port: null };
  if (!/^\d+$/.test(trimmed))
    return { ok: false, message: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto)." };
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
  return typeof code === "string" && SETTINGS_ERROR_CODES2.has(code) ? code : undefined;
}
var SETTINGS_ERROR_FALLBACKS = {
  token_env_locked: "Quota bridge token is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN).",
  invalid_token: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`,
  port_env_locked: "Quota bridge port is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT).",
  invalid_port: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).",
  invalid_auth_method: "Invalid authentication method.",
  invalid_input: "Invalid setting value.",
  storage_failed: "Failed to save Antigravity settings."
};
function formatSettingsError(err) {
  const code = extractSettingsErrorCode(err);
  const rawDataMsg = isRecord(err) && isRecord(err.data) && typeof err.data.message === "string" ? normalizeSingleLine(err.data.message) : "";
  const rawErrMsg = err instanceof Error && err.message.trim() ? normalizeSingleLine(err.message) : isRecord(err) && typeof err.message === "string" && err.message.trim() ? normalizeSingleLine(err.message) : "";
  if (!rawDataMsg && !rawErrMsg && code)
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
      for (const [k, fv] of Object.entries(v))
        if (fv !== undefined && (k !== "hasTokenOverride" || fv === true))
          count += 1;
    } else
      count += 1;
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
var getRowValue = (obj, rowId) => {
  const [sec, key] = rowId.split(".");
  return key ? isRecord(obj[sec]) ? obj[sec][key] : undefined : obj[sec];
};
var patchRowValue = (rowId, val) => {
  const [sec, key] = rowId.split(".");
  return key ? { [sec]: { [key]: val } } : { [sec]: val };
};
var sw = (section, rowId, id, title, tuiLabel, description, keywords, extra) => ({
  section,
  rowId,
  id,
  title,
  tuiLabel,
  description,
  keywords,
  ...extra,
  kind: "switch",
  read: (e) => getRowValue(e, rowId),
  overridden: (o) => getRowValue(o, rowId) !== undefined,
  patch: (next) => patchRowValue(rowId, next)
});
var AGY_SETTINGS_CONTROL_ROWS = [
  sw("desktop-tui", "gui.quotaPill", "agy-gui-quota-pill", "Desktop quota pill", "Composer quota pill", "Show the Antigravity quota and status pill above the composer in OpenCode Desktop.", "antigravity agy gui desktop quota pill composer badge", { tuiDesc: "Show the Antigravity quota pill in the OpenCode Desktop composer." }),
  sw("desktop-tui", "gui.commands", "agy-gui-commands", "Desktop command palette actions", "Desktop palette actions", "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette.", "antigravity agy gui desktop commands palette", { tuiDesc: "Register Antigravity actions in the OpenCode Desktop command palette." }),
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
    formatTuiValue: (e) => formatQuotaIndicatorLabel(e.tui.quotaIndicator)
  },
  sw("desktop-tui", "tui.sidebar", "agy-tui-sidebar", "TUI sidebar quota panel", "Sidebar quota panel", "Show Antigravity quota groups and alerts in the TUI sidebar.", "antigravity agy tui sidebar quota panel"),
  sw("desktop-tui", "tui.commands", "agy-tui-commands", "TUI command palette actions", "Command palette actions", "Register Antigravity commands in the TUI command palette.", "antigravity agy tui commands palette", { tuiDesc: "Show status, quota, refresh, and update commands in the palette. Settings stays reachable." }),
  sw("updates", "updates.autoCheck", "agy-updates-auto-check", "Automatic update checks", "Automatic update checks", "Check for opencode-agy-client npm package updates every 24 hours.", "antigravity agy updates auto check 24h npm", { tuiDesc: "Check for new npm versions of opencode-agy-client every 24 hours." }),
  sw("bridges", "codeMode.enabled", "agy-bridge-code-mode", "Code Mode bridge", "Read-only Code Mode", "Expose the read-only Code Mode MCP server (code) to Antigravity sessions.", "antigravity agy bridge codemode code mode mcp", { tuiDesc: "Expose the isolated read-only Code Mode MCP server to Antigravity sessions.", searchDesc: "Expose the read-only Code Mode MCP server to Antigravity sessions" }),
  sw("bridges", "skills", "agy-bridge-skills", "Skills bridge", "OpenCode skills bridge", "Expose the read-only opencode-skill MCP server for OpenCode skills.", "antigravity agy bridge skills opencode-skill mcp", { tuiDesc: "Expose read-only opencode-skill tools so Antigravity can load OpenCode skills." }),
  sw("bridges", "worktrees", "agy-bridge-worktrees", "Worktrees bridge", "OpenCode worktrees bridge", "Expose the opencode-worktree MCP server for git worktree management.", "antigravity agy bridge worktrees git opencode-worktree mcp", { tuiDesc: "Expose opencode-worktree tools for listing, creating, and moving session worktrees." }),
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
    formatTuiValue: (e) => formatAuthMethodLabel(e.authMethod)
  },
  sw("mcp-forward", "mcpForward.enabled", "agy-mcp-forward-enabled", "Enable MCP forwarding", "MCP forwarding to ACP", "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions.", "antigravity agy mcpForward mcp forwarding allow deny acp", { tuiDesc: "Forward allowlisted OpenCode MCP servers directly to agy acp sessions." }),
  sw("quota-bridge", "quotaBridge.enabled", "agy-quota-bridge-enabled", "Enable local quota bridge", "Quota HTTP bridge", "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota.", "antigravity agy quotaBridge quota bridge http opencode-quota", { tuiDesc: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota (applies immediately).", toastMessage: (next) => next ? "Local quota bridge enabled." : "Local quota bridge disabled." })
];
var AGY_CONTROL_BY_ROW_ID = /* @__PURE__ */ new Map(AGY_SETTINGS_CONTROL_ROWS.map((c) => [c.rowId, c]));
var AGY_COMMAND_DESCRIPTORS = [
  { id: "status", title: "Antigravity: Show status", description: "Show Antigravity ACP bridge and session status", keywords: "antigravity agy acp status", group: "Antigravity", section: "session" },
  { id: "status.verbose", title: "Antigravity: Show verbose status", description: "Show detailed Antigravity ACP diagnostics and session state", keywords: "antigravity agy acp status verbose diagnostics", group: "Antigravity", section: "session" },
  { id: "quota", title: "Antigravity: Show quota", description: "Fetch and display remaining Antigravity model quota", keywords: "antigravity agy quota usage limits", group: "Antigravity", section: "model" },
  { id: "refresh", title: "Antigravity: Refresh ACP session", description: "Drop the active Antigravity ACP process while preserving OpenCode chat history", keywords: "antigravity agy acp refresh reset restart", group: "Antigravity", section: "session" },
  { id: "update.check", title: "Antigravity: Check for updates", description: "Check for opencode-agy-client updates and install if available", keywords: "antigravity agy update upgrade version check", group: "Antigravity", section: "general" },
  { id: "update.auto", title: "Antigravity: Toggle automatic update checks", description: "Toggle automatic 24-hour update checks for opencode-agy-client", keywords: "antigravity agy update auto check toggle", group: "Antigravity", section: "general" }
];
var AUTO_UPDATE_COMMAND_TITLES = { on: "Antigravity: Automatic update checks (On)", off: "Antigravity: Automatic update checks (Off)" };

// src/gui-helpers.ts
var GUI_PROVIDER_ID = "agy-client";
var nonEmpty = (v) => typeof v === "string" && v.trim() ? v.trim() : undefined;
var resolveGuiSessionDirectory = (session) => nonEmpty(session?.location?.directory) ?? nonEmpty(session?.directory);
function toGuiServerConnection(serverId, ref, fallbackClient) {
  return !ref || ref.connected !== true ? undefined : { serverId, connected: true, client: ref.client ?? fallbackClient, ...ref.data ? { data: ref.data } : {} };
}
function resolveGuiServerConnection(session, servers, fallbackClient) {
  if (!session)
    return;
  const ss = session.server;
  const rawId = nonEmpty(ss?.id) ?? "";
  const live = (rawId ? servers?.get(rawId) : undefined) ?? ss;
  if (!live)
    return;
  return toGuiServerConnection(nonEmpty(live.id) ?? (rawId || "default"), { ...live, client: live.client ?? ss?.client, data: live.data ?? ss?.data }, fallbackClient);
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
  return { client: session?.server?.client ?? fallbackClient, serverId: nonEmpty(session?.server?.id) ?? "default", ...sessionID ? { sessionID } : {}, ...directory ? { directory } : {}, ...options ? { options } : {} };
}
function resolveGuiQuotaRequest(serverId, directory, refreshTick) {
  const dir = nonEmpty(directory);
  return { serverId: nonEmpty(serverId) ?? "default", ...dir ? { directory: dir } : {}, refreshTick };
}
var isSameGuiQuotaRequest = (a, b) => a.serverId === b.serverId && a.directory === b.directory && a.refreshTick === b.refreshTick;
function selectServerQuotaEntries(serverId, fetched, manual, ...extra) {
  return [fetched, manual, ...extra].filter((s) => s !== undefined && s.serverId === serverId).sort((a, b) => b.updatedAt - a.updatedAt)[0]?.entries ?? [];
}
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
  const capsule = quotaBadge ? quotaBadge.isAlert ? { label: formatGuiPillLabel(quotaBadge), icon: quotaBadge.level === "low" ? "circle-exclamation" : "warning", tone: quotaBadge.level === "low" ? "danger" : "warning", quotaDetail: formatGuiQuotaRowDetail(quotaBadge) } : { label: formatGuiPillLabel(quotaBadge), icon: idleIcon, tone: undefined, quotaDetail: formatGuiQuotaRowDetail(quotaBadge) } : sidebarAlert || input.hasError ? { label: "AGY", icon: "warning", tone: "warning", quotaDetail: "unavailable" } : { label: input.loading ? "AGY …" : "AGY", icon: idleIcon, tone: undefined, quotaDetail: input.loading ? "loading…" : undefined };
  const alertDetail = activeBlock?.kind === "tos_disabled" ? "ToS" : activeBlock?.kind === "cooldown" ? `paused${formatCompactCooldown(activeBlock.untilMs, nowMs)}` : undefined;
  const rows = [
    ...sidebarAlert ? [{ id: "alert", label: sidebarAlert.text, icon: sidebarAlert.level === "low" ? "circle-exclamation" : "warning", tone: sidebarAlert.level === "low" ? "danger" : "warning", ...alertDetail ? { detail: alertDetail } : {} }] : [],
    ...normalizeQuotaEntries(input.entries).map((item) => ({
      id: `bucket-${item.index}`,
      label: item.label,
      icon: "status",
      detail: `${item.pct}%${formatBadgeReset(item.entry, item.pct, nowMs)}`
    })),
    { id: "status", label: "Show status", icon: "info", run: input.actions.showStatus },
    { id: "status-verbose", label: "Show verbose status", icon: "code-lines", run: input.actions.showVerboseStatus },
    { id: "quota", label: "Show quota", icon: "speed-test", ...capsule.quotaDetail ? { detail: capsule.quotaDetail } : {}, ...capsule.tone ? { tone: capsule.tone } : {}, run: input.actions.showQuota },
    { id: "refresh", label: "Refresh ACP session", icon: "refresh", run: input.actions.refreshSession },
    ...input.actions.checkForUpdates ? [input.updateAvailable ? { id: "update", label: "Update available", detail: "Install", icon: "download", tone: "success", run: input.actions.checkForUpdates } : { id: "update", label: "Check for updates", icon: "download", run: input.actions.checkForUpdates }] : []
  ];
  return { label: capsule.label, icon: capsule.icon, ...capsule.tone ? { tone: capsule.tone } : {}, title: "Antigravity", rows };
}
var AGY_SETTINGS_PAGE_ID = "antigravity";
var MCP_ACCESS_SELECT_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" }
];
var AGY_SETTINGS_SEARCH_ENTRIES = [
  { id: AGY_SETTINGS_PAGE_ID, title: "Antigravity", description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings", keywords: "antigravity agy acp plugin settings" },
  ...AGY_SETTINGS_CONTROL_ROWS.map((c) => ({ id: c.id, title: c.title, description: c.searchDesc ?? c.description.replace(/\.$/, ""), keywords: c.keywords })),
  { id: "agy-updates-check-now", title: "Check for updates", description: "Check npm for a newer opencode-agy-client release and install if available", keywords: "antigravity agy update upgrade version check now" },
  { id: "agy-codemode-mcp", title: "Code Mode MCP access", description: "Choose which read-only OpenCode MCP servers are allowed or denied in Code Mode", keywords: "antigravity agy codemode mcpAllow mcpDeny allowlist denylist mcp servers" },
  { id: "agy-quota-bridge-token", title: "Quota bridge access token", description: "Manage the optional fixed access token for the local quota bridge", keywords: "antigravity agy quotaBridge token secret bearer auth" },
  { id: "agy-quota-bridge-port", title: "Quota bridge port", description: "Use a fixed localhost port (1 to 65535) for the local quota bridge, or an automatic localhost port", keywords: "antigravity agy quotaBridge port localhost http fixed auto" },
  { id: "agy-settings-reset", title: "Reset Antigravity settings", description: "Clear saved settings and revert to defaults", keywords: "antigravity agy reset defaults saved clear" }
];
function resolveGuiSettingsServerConnection(session, servers, fallbackClient) {
  const fromSession = resolveGuiServerConnection(session, servers, fallbackClient);
  if (fromSession)
    return fromSession;
  for (const id of ["sidecar", ...typeof servers?.list === "function" ? servers.list() : []]) {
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
      parts.push("not eligible for Code Mode");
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
  if (state.kind === "env")
    return `Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_TOKEN${masked}. Read-only; unset the environment variable to manage the token here.`;
  if (state.kind === "stored" && tokenInfo.configured)
    return `Saved token${masked}. Enter a new token (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters) to replace it, or clear it below.`;
  return `No fixed token set (using a temporary per-session token). Enter at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters to set one.`;
}
function formatQuotaBridgePortDescription(portInfo) {
  const shownPort = portInfo.port > 0 ? String(portInfo.port) : "Auto (OS-assigned)";
  const st = resolveQuotaBridgePortState(portInfo);
  if (st === "env")
    return `Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_PORT (${shownPort}). Read-only; unset the environment variable to manage the port here.`;
  return st === "stored" ? `Fixed localhost port ${shownPort}. Enter a new port from 1 to 65535, or 0 to use Auto.` : "Automatic localhost port. Enter a number from 1 to 65535 to set a fixed port, or 0 for Auto.";
}

// src/gui.ts
var RECONNECT_DEBOUNCE_MS = 2000;
var AGY_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' + 'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="8" cy="8" rx="6.3" ry="3.15" transform="rotate(-30 8 8)"/><circle cx="8" cy="8" r="2.25"/></svg>';
var UpdatePrefsSchema = import_effect.Schema.Struct({ autoCheck: import_effect.Schema.Boolean, lastCheckedAt: import_effect.Schema.Number });
var gui_default = import_gui.Plugin.define({
  icons: { antigravity: AGY_ICON_SVG },
  stores: { updatePrefs: import_gui.Store.global(UpdatePrefsSchema, { autoCheck: true, lastCheckedAt: 0 }) },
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
        effectiveGui: { quotaPill: true, commands: true },
        settingsSnapshot: undefined,
        settingsLoading: false,
        settingsSaving: false,
        settingsError: undefined,
        settingsNeedsRefresh: false,
        tokenDraft: "",
        portDraft: ""
      }
    });
    let autoCheckOverride;
    let updateStatus = "idle";
    let cancelAutoUpdateCheck;
    const lastQuotaFetchByServer = new Map;
    const lastClientByServer = new Map;
    const quotaSeq = createQuotaSequenceGuard();
    let disposed = false;
    let stopActiveSubscription;
    let stopActiveSettingsSubscription;
    let activeSettingsConnection;
    const currentPortDraft = () => typeof guiState.portDraft === "string" ? guiState.portDraft : "";
    const isCommandsEnabled = () => guiState.effectiveGui?.commands ?? true;
    const isQuotaPillEnabled = () => guiState.effectiveGui?.quotaPill ?? true;
    const getUpdatePrefs = () => ({
      autoCheck: autoCheckOverride ?? ctx.stores.updatePrefs.value.autoCheck,
      lastCheckedAt: ctx.stores.updatePrefs.value.lastCheckedAt
    });
    const showToast = (title, description, variant = "default", extra = {}) => ctx.toast.show({ title, description, variant, ...extra });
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
    function serverIdForSessionID(sessionID) {
      const id = sessionID ? ctx.sessions.list().find((e) => e.id === sessionID)?.server?.id : undefined;
      return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
    }
    function setServerAlert(serverId, block, alert) {
      updateGuiState((draft) => {
        draft.blocks ??= {};
        draft.alerts ??= {};
        if (!block || block.kind === "none")
          delete draft.blocks[serverId];
        else
          draft.blocks[serverId] = block;
        if (!alert)
          delete draft.alerts[serverId];
        else
          draft.alerts[serverId] = alert;
      });
    }
    function applyBlockTransition(serverId, event) {
      const transition = nextBlockAlertState({ block: guiState.blocks?.[serverId], alert: guiState.alerts?.[serverId] }, event);
      setServerAlert(serverId, transition.block, transition.alert);
      return transition;
    }
    function clearServerQuotaState(serverId) {
      lastQuotaFetchByServer.delete(serverId);
      applyBlockTransition(serverId, { kind: "session_reset" });
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        delete draft.manualQuotas[serverId];
        delete draft.pushedQuotas[serverId];
      });
    }
    const bumpRefreshTick = () => updateGuiState((draft) => {
      draft.refreshTick += 1;
    });
    function applyServerQuota(serverId, entries, updatedAt, source) {
      lastQuotaFetchByServer.set(serverId, updatedAt);
      applyBlockTransition(serverId, { kind: "quota_updated" });
      updateGuiState((draft) => {
        draft.manualQuotas ??= {};
        draft.pushedQuotas ??= {};
        const snapshot = { serverId, entries: entries.map((e) => ({ ...e })), updatedAt };
        if (source === "manual")
          draft.manualQuotas[serverId] = snapshot;
        else
          draft.pushedQuotas[serverId] = snapshot;
      });
    }
    function applyServerError(serverId, err) {
      const block = extractBlockStateFromRpcError(err);
      setServerAlert(serverId, block.kind === "cooldown" || block.kind === "tos_disabled" ? block : undefined, block.message);
    }
    function applySettingsSnapshot(snapshot, opts) {
      setUpdatePrefs({ autoCheck: snapshot.effective.updates.autoCheck });
      updateGuiState((draft) => {
        draft.settingsSnapshot = snapshot;
        draft.settingsError = undefined;
        draft.effectiveGui = { quotaPill: snapshot.effective.gui.quotaPill, commands: snapshot.effective.gui.commands };
        if (opts?.requiresRefresh)
          draft.settingsNeedsRefresh = true;
        if (opts?.clearTokenDraft)
          draft.tokenDraft = "";
        if (opts?.clearPortDraft)
          draft.portDraft = "";
      });
    }
    const callStop = (stop) => {
      if (stop)
        try {
          stop();
        } catch {}
    };
    function keyedConnection(source, start) {
      let stopActive;
      const stop = () => {
        const active = stopActive;
        stopActive = undefined;
        callStop(active);
      };
      import_gui.createKeyed(source, (conn) => {
        const sub = new AbortController;
        const onAbort = () => sub.abort();
        ctx.signal.addEventListener("abort", onAbort, { once: true });
        const stopHandlers = start(conn, sub);
        stopActive = () => {
          ctx.signal.removeEventListener("abort", onAbort);
          sub.abort();
          stopHandlers();
        };
      }, { equals: isSameGuiServerConnection, otherwise: stop });
      return stop;
    }
    const resolveTarget = (session, signal) => resolveGuiRpcTarget(session ?? ctx.sessions.current(), ctx.client, signal);
    function resolveSettingsTarget(conn, signal) {
      const session = ctx.sessions.current();
      const resolvedConn = conn ?? activeSettingsConnection ?? resolveGuiSettingsServerConnection(session, ctx.servers, ctx.client);
      if (!resolvedConn)
        return resolveTarget(session, signal);
      const directory = resolveGuiSessionDirectory(session);
      const options = buildGuiRpcOptions(directory, signal);
      return { client: resolvedConn.client, serverId: resolvedConn.serverId, ...directory ? { directory } : {}, ...options ? { options } : {} };
    }
    async function fetchSettings(conn, options) {
      const sig = combineAbortSignals(ctx.signal, options?.signal);
      if (disposed || sig?.aborted)
        return;
      if (!options?.silent)
        updateGuiState((d) => {
          d.settingsLoading = true;
          d.settingsError = undefined;
        });
      const target = resolveSettingsTarget(conn, sig);
      try {
        const parsed = parseSettingsSnapshot(await target.client.rpc(AgyRpc).getSettings({}, target.options));
        if (disposed || sig?.aborted || ctx.signal.aborted)
          return;
        if (!parsed) {
          if (!options?.silent)
            updateGuiState((d) => {
              d.settingsError = "Received an invalid settings response from the Antigravity server.";
            });
          return;
        }
        applySettingsSnapshot(parsed);
        return parsed;
      } catch (err) {
        if (!disposed && !sig?.aborted && !ctx.signal.aborted && !options?.silent)
          updateGuiState((d) => {
            d.settingsError = formatSettingsError(err);
          });
        return;
      } finally {
        if (!disposed && !options?.silent && !ctx.signal.aborted)
          updateGuiState((d) => {
            d.settingsLoading = false;
          });
      }
    }
    async function commitSettings(request) {
      if (disposed || ctx.signal.aborted || guiState.settingsSaving)
        return false;
      const isReset = "reset" in request;
      if (isReset) {
        const ok = await ctx.dialogs.confirm({ title: "Reset Antigravity settings?", description: "This clears all saved settings and reverts to built-in defaults.", confirm: "Reset all settings", cancel: "Cancel", danger: true });
        if (disposed || ctx.signal.aborted || !ok)
          return false;
      }
      const target = resolveSettingsTarget(undefined, ctx.signal);
      const rpc = target.client.rpc(AgyRpc);
      updateGuiState((d) => {
        d.settingsSaving = true;
        d.settingsError = undefined;
      });
      try {
        const raw = isReset ? await rpc.resetSettings({}, target.options) : await rpc.updateSettings(request.patch, target.options);
        if (disposed || ctx.signal.aborted)
          return false;
        const parsed = parseSettingsChangedEvent(raw);
        if (!parsed)
          throw new Error("Received an invalid settings response from the Antigravity server.");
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
        if (disposed || ctx.signal.aborted)
          return false;
        const msg = formatSettingsError(err);
        updateGuiState((d) => {
          d.settingsError = msg;
        });
        showToast("Antigravity Settings", msg, "error");
        return false;
      } finally {
        if (!disposed && !ctx.signal.aborted)
          updateGuiState((d) => {
            d.settingsSaving = false;
          });
      }
    }
    async function saveQuotaBridgeField(kind) {
      if (kind === "token") {
        const v = validateQuotaBridgeTokenInput(guiState.tokenDraft);
        if (v.ok === false) {
          updateGuiState((d) => {
            d.settingsError = v.message;
          });
          return;
        }
        await commitSettings({ patch: { quotaBridge: { token: v.token } }, clearTokenDraft: true, successMessage: "Quota bridge token saved." });
      } else {
        const v = validateQuotaBridgePortInput(currentPortDraft());
        if (v.ok === false) {
          updateGuiState((d) => {
            d.settingsError = v.message;
          });
          return;
        }
        await commitSettings({ patch: { quotaBridge: { port: v.port } }, clearPortDraft: true, successMessage: v.port === null ? "Quota bridge port set to Auto." : "Quota bridge port saved." });
      }
    }
    async function copyToClipboard(text, title) {
      try {
        await ctx.system.copy(text);
        if (!disposed && !ctx.signal.aborted)
          showToast(title, "Copied to clipboard.", "success");
      } catch (err) {
        if (!disposed && !ctx.signal.aborted)
          showToast(title, formatRpcError(err), "error");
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
            import_solid_js.createComponent(ui.Button, { variant: "neutral", icon: "copy", onClick: () => {
              copyToClipboard(options.copyText, options.title);
            }, children: "Copy" }),
            import_solid_js.createComponent(ui.Button, { variant: "contrast", autofocus: true, onClick: () => dialog.close(), children: "Close" })
          ];
        }
      }));
    }
    async function runStatus(verbose = false, targetSession) {
      const title = verbose ? "Antigravity Status (Verbose)" : "Antigravity Status";
      const target = resolveTarget(targetSession, ctx.signal);
      try {
        const res = parseStatusResponse(await target.client.rpc(AgyRpc).status({ ...target.sessionID ? { sessionID: target.sessionID } : {}, ...verbose ? { verbose: true } : {} }, target.options));
        if (disposed || ctx.signal.aborted)
          return;
        if (res.block) {
          quotaSeq.invalidate();
          applyBlockTransition(target.serverId, { kind: "state_changed", block: res.block });
        }
        const markdown = res.markdown ?? res.summary;
        openModal({ title, size: verbose ? "x-large" : "large", copyText: markdown, renderBody: () => import_solid_js.createComponent(ctx.ui.Markdown, { text: markdown }) });
      } catch (err) {
        if (!disposed && !ctx.signal.aborted)
          showToast(title, formatRpcError(err), "error");
      }
    }
    async function runQuota(targetSession) {
      const target = resolveTarget(targetSession, ctx.signal);
      const seq = quotaSeq.next();
      try {
        const res = parseQuotaResponse(await target.client.rpc(AgyRpc).quota({}, target.options));
        if (disposed || ctx.signal.aborted)
          return;
        if (!disposed && quotaSeq.isLatest(seq))
          applyServerQuota(target.serverId, res.entries, Date.now(), "manual");
        const formatted = formatQuotaDialogMessage(res.entries, res.text);
        openModal({ title: "Antigravity Quota", size: "large", copyText: formatted, renderBody: () => import_solid_js.createComponent(ctx.ui.Code, { content: formatted, language: "text" }) });
      } catch (err) {
        if (disposed || ctx.signal.aborted)
          return;
        if (!disposed && quotaSeq.isLatest(seq))
          applyServerError(target.serverId, err);
        showToast("Antigravity Quota", formatRpcError(err), "error");
      }
    }
    async function runRefresh(targetSession) {
      const target = resolveTarget(targetSession, ctx.signal);
      if (!target.sessionID) {
        showToast("Antigravity: Refresh ACP session", "Open a session first to refresh its Antigravity ACP session.", "default", { icon: "warning" });
        return;
      }
      try {
        await target.client.rpc(AgyRpc).reset({ sessionID: target.sessionID }, target.options);
        if (disposed || ctx.signal.aborted)
          return;
        updateGuiState((d) => {
          d.settingsNeedsRefresh = false;
        });
        showToast("Antigravity ACP session refreshed", "Your OpenCode chat history is preserved; the next message will start a fresh ACP session with recent chat context carried over (up to 64 KB).", "success");
      } catch (err) {
        if (!disposed && !ctx.signal.aborted)
          showToast("Antigravity: Refresh ACP session", formatRpcError(err), "error");
      }
    }
    async function runCheckForUpdates(options) {
      const target = resolveTarget(options.session, ctx.signal);
      const locInput = target.directory ? { location: { directory: target.directory } } : undefined;
      const reqOpts = ctx.signal ? { signal: ctx.signal } : undefined;
      await runAgyUpdateFlow({
        isAborted: () => disposed || ctx.signal.aborted,
        getStatus: () => updateStatus,
        setStatus: (s) => {
          updateStatus = s;
          updateGuiState((d) => {
            d.updateStatus = s;
          });
        },
        setUpdateAvailable: (a) => updateGuiState((d) => {
          d.updateAvailable = a;
        }),
        listPlugins: () => target.client.plugin.list(locInput, reqOpts),
        checkPlugin: (t) => target.client.plugin.check({ ...locInput ?? {}, target: t }, reqOpts),
        updatePlugin: (t) => target.client.plugin.update({ ...locInput ?? {}, targets: [t] }, reqOpts),
        recordLastCheckedAt: (nowMs) => setUpdatePrefs({ lastCheckedAt: nowMs }),
        showInfo: (desc) => showToast("Antigravity Updates", desc),
        showAutoUpdateAvailable: (v) => showToast("Antigravity Update Available", formatUpdateAvailableMessage(v), "default", {
          duration: 1e4,
          actions: [{ label: "Install update", run: () => {
            runCheckForUpdates({ manual: true, session: options.session });
          } }]
        }),
        confirmInstall: (v) => ctx.dialogs.confirm({ title: "Antigravity Update Available", description: `${formatUpdateAvailableMessage(v)} OpenCode will download the update and reload the plugin.`, confirm: "Install update", cancel: "Later" }),
        showUpdating: () => {
          const loading = showToast("Updating opencode-agy-client", "Downloading and installing update...", "loading", { persistent: true });
          return () => loading.dismiss();
        },
        showUpdated: () => showToast("Antigravity Updated", "opencode-agy-client updated. Reload or restart OpenCode Desktop if needed for GUI changes.", "success"),
        showError: (desc) => showToast("Antigravity Updates", desc, "error")
      }, options);
    }
    function toggleAutoUpdateCheck() {
      const next = !getUpdatePrefs().autoCheck;
      setUpdatePrefs({ autoCheck: next });
      showToast("Antigravity Updates", next ? "Automatic update checks enabled (checks every 24h)." : "Automatic update checks disabled.");
      const target = resolveSettingsTarget(undefined, ctx.signal);
      target.client.rpc(AgyRpc).updateSettings({ updates: { autoCheck: next } }, target.options).then((raw) => {
        if (disposed || ctx.signal.aborted)
          return;
        const parsed = parseSettingsChangedEvent(raw);
        if (parsed)
          applySettingsSnapshot(parsed);
      }).catch(() => {
        return;
      });
    }
    stopActiveSettingsSubscription = keyedConnection(() => resolveGuiSettingsServerConnection(ctx.sessions.current(), ctx.servers, ctx.client), (conn, sub) => {
      callStop(stopActiveSettingsSubscription);
      activeSettingsConnection = conn;
      const unsubRpc = subscribeAgyRpcEvents(conn.data, {
        onSettingsChanged: (event) => {
          if (!sub.signal.aborted)
            applySettingsSnapshot(event, { requiresRefresh: event.requiresRefresh });
        },
        onStateChanged: (block) => {
          if (sub.signal.aborted)
            return;
          quotaSeq.invalidate();
          const tr = applyBlockTransition(conn.serverId, { kind: "state_changed", block });
          if (tr.notice)
            showToast(tr.notice.title, tr.notice.message, tr.notice.transition === "blocked" ? block.kind === "tos_disabled" ? "error" : "default" : "success");
          if (tr.resumed && isQuotaPillEnabled())
            bumpRefreshTick();
        },
        onSessionReset: (payload) => {
          if (sub.signal.aborted)
            return;
          const sid = serverIdForSessionID(payload.sessionID) ?? conn.serverId;
          clearServerQuotaState(sid);
          if (sid === conn.serverId)
            bumpRefreshTick();
          showToast("Antigravity", SESSION_RESET_TOAST_MESSAGE);
        }
      });
      const unsubReconn = subscribeServerReconnect(conn.data, () => {
        if (!sub.signal.aborted)
          fetchSettings(conn, { silent: true, signal: sub.signal });
      });
      fetchSettings(conn, { silent: true, signal: sub.signal });
      return () => {
        unsubRpc();
        unsubReconn();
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
    for (const d of AGY_COMMAND_DESCRIPTORS) {
      ctx.add(import_gui.Command, {
        id: d.id,
        group: "Antigravity",
        description: d.description,
        keywords: d.keywords,
        section: d.section,
        get title() {
          return d.id === "update.auto" ? getUpdatePrefs().autoCheck ? AUTO_UPDATE_COMMAND_TITLES.on : AUTO_UPDATE_COMMAND_TITLES.off : d.title;
        },
        get enabled() {
          return isCommandsEnabled();
        },
        run: COMMAND_RUNNERS[d.id]
      });
    }
    const activeAgySession = () => {
      const s = ctx.sessions.current();
      return s && ctx.screen.current()?.composer.model()?.providerID === GUI_PROVIDER_ID ? s : undefined;
    };
    let lastQuotaRequest;
    function currentQuotaRequest() {
      if (!isQuotaPillEnabled())
        return;
      const session = activeAgySession();
      const conn = resolveGuiServerConnection(session, ctx.servers, ctx.client);
      if (!session || !conn || isBlockActive(guiState.blocks?.[conn.serverId], Date.now()))
        return;
      const next = resolveGuiQuotaRequest(conn.serverId, resolveGuiSessionDirectory(session), guiState.refreshTick);
      if (lastQuotaRequest && isSameGuiQuotaRequest(lastQuotaRequest, next))
        return lastQuotaRequest;
      lastQuotaRequest = next;
      return next;
    }
    const quotaFetch = import_gui.createLatest(currentQuotaRequest, async (request, signal) => {
      const live = ctx.servers.get(request.serverId);
      if (disposed)
        return;
      if (live && live.connected !== true)
        return;
      const serverClient = live?.client ?? ctx.sessions.current()?.server.client ?? ctx.client;
      const sig = combineAbortSignals(ctx.signal, signal);
      const options = buildGuiRpcOptions(request.directory, sig);
      const seq = quotaSeq.next();
      try {
        const res = parseQuotaResponse(await serverClient.rpc(AgyRpc).quota({}, options));
        if (disposed || sig?.aborted || !quotaSeq.isLatest(seq))
          return;
        const now = Date.now();
        lastQuotaFetchByServer.set(request.serverId, now);
        setServerAlert(request.serverId, undefined, undefined);
        return { serverId: request.serverId, entries: res.entries.map((e) => ({ ...e })), updatedAt: now };
      } catch (err) {
        if (!disposed && !sig?.aborted && quotaSeq.isLatest(seq))
          applyServerError(request.serverId, err);
        throw err;
      }
    });
    stopActiveSubscription = keyedConnection(() => isQuotaPillEnabled() ? resolveGuiServerConnection(activeAgySession(), ctx.servers, ctx.client) : undefined, (conn, sub) => {
      callStop(stopActiveSubscription);
      const syncAfterReconnect = (skipDebounce = false) => {
        if (sub.signal.aborted)
          return;
        const lastFetch = lastQuotaFetchByServer.get(conn.serverId) ?? 0;
        if (!skipDebounce && lastFetch > 0 && Date.now() - lastFetch < RECONNECT_DEBOUNCE_MS)
          return;
        (async () => {
          const raw = await conn.client.rpc(AgyRpc).status({}, { signal: sub.signal }).catch(() => {
            return;
          });
          if (sub.signal.aborted)
            return;
          const block = parseStatusResponse(raw).block;
          if (block) {
            quotaSeq.invalidate();
            applyBlockTransition(conn.serverId, { kind: "state_changed", block });
            if (isBlockActive(block, Date.now()))
              return;
          }
          bumpRefreshTick();
        })();
      };
      const prev = lastClientByServer.get(conn.serverId);
      lastClientByServer.set(conn.serverId, conn.client);
      if (prev !== undefined && prev !== conn.client)
        syncAfterReconnect(true);
      const unsubRpc = subscribeAgyRpcEvents(conn.data, {
        onQuotaUpdated: (p) => {
          if (!sub.signal.aborted) {
            quotaSeq.next();
            applyServerQuota(conn.serverId, p.entries, p.updatedAt, "pushed");
          }
        }
      });
      const unsubReconn = subscribeServerReconnect(conn.data, () => syncAfterReconnect(false));
      const timer = setInterval(() => {
        if (sub.signal.aborted)
          return;
        const live = ctx.servers.get(conn.serverId);
        if (live && live.connected !== true)
          return;
        if (!isBlockActive(guiState.blocks?.[conn.serverId], Date.now()))
          bumpRefreshTick();
      }, QUOTA_REFRESH_INTERVAL_MS);
      return () => {
        clearInterval(timer);
        unsubRpc();
        unsubReconn();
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
        const isActive = activeAgySession()?.server.id === serverId;
        const now = Date.now();
        const block = guiState.blocks?.[serverId];
        const expired = block?.kind === "cooldown" && !isBlockActive(block, now);
        const liveError = isActive && quotaFetch.error !== undefined ? formatRpcError(quotaFetch.error) : undefined;
        const alert = (expired ? undefined : guiState.alerts?.[serverId]) ?? liveError;
        return buildComposerPillView({
          providerID: model.providerID,
          modelID: model.modelID,
          idleIcon: agyIcon,
          entries: selectServerQuotaEntries(serverId, quotaFetch.latest, guiState.manualQuotas?.[serverId], guiState.pushedQuotas?.[serverId]),
          ...block ? { block } : {},
          ...alert ? { alert } : {},
          loading: isActive && quotaFetch.loading,
          hasError: Boolean(alert) || isActive && quotaFetch.error !== undefined,
          updateAvailable: Boolean(guiState.updateAvailable),
          nowMs: now,
          actions: {
            showStatus: () => void runStatus(false, session),
            showVerboseStatus: () => void runStatus(true, session),
            showQuota: () => void runQuota(session),
            refreshSession: () => void runRefresh(session),
            checkForUpdates: () => void runCheckForUpdates({ manual: true, session })
          }
        });
      }
    });
    ctx.add(import_gui.SettingsPage, {
      id: AGY_SETTINGS_PAGE_ID,
      title: "Antigravity",
      icon: agyIcon,
      entries: AGY_SETTINGS_SEARCH_ENTRIES,
      render() {
        const ui = ctx.ui;
        if (!guiState.settingsSnapshot && !guiState.settingsLoading)
          fetchSettings(undefined, { silent: false });
        const section = (title, children) => import_solid_js.createComponent(ui.SettingsSection, { title, get children() {
          return children();
        } });
        const infoRow = (opts) => import_solid_js.createComponent(ui.SettingsRow, {
          ...opts.id !== undefined ? { id: opts.id } : {},
          title: opts.title,
          ...opts.description !== undefined ? { get description() {
            return typeof opts.description === "function" ? opts.description() : opts.description;
          } } : {},
          ...opts.children ? { get children() {
            return opts.children();
          } } : {}
        });
        const renderQuotaBridgeValidation = (message) => import_solid_js.createComponent((props) => {
          const t = props.message().trim();
          return t ? infoRow({ title: t }) : [];
        }, { message });
        const controlRow = (spec, eff) => infoRow({
          id: spec.id,
          title: spec.title,
          description: spec.description,
          children: () => spec.kind === "switch" ? import_solid_js.createComponent(ui.Switch, {
            label: spec.title,
            hideLabel: true,
            get checked() {
              return Boolean(spec.read(eff));
            },
            get disabled() {
              return guiState.settingsSaving;
            },
            onChange: (checked) => {
              commitSettings({ patch: spec.patch(checked) });
            }
          }) : import_solid_js.createComponent(ui.Select, {
            label: spec.title,
            options: (spec.options ?? []).map((o) => ({ value: o.value, label: o.label })),
            get value() {
              return spec.readSelect?.(eff);
            },
            get disabled() {
              return guiState.settingsSaving;
            },
            onChange: (val) => {
              if (spec.patchSelect)
                commitSettings({ patch: spec.patchSelect(val) });
            }
          })
        });
        const renderMcpRows = (scope, snap) => {
          const allow = scope === "codeMode" ? snap.effective.codeMode.mcpAllow : snap.effective.mcpForward.allow;
          const deny = scope === "codeMode" ? snap.effective.codeMode.mcpDeny : snap.effective.mcpForward.deny;
          const rows = buildMcpServerRows(snap.availableMcpServers, allow, deny, scope);
          if (rows.length === 0) {
            return [infoRow({
              title: "No OpenCode MCP servers detected",
              description: scope === "codeMode" ? "Configure MCP servers in OpenCode to control Code Mode read-only proxying." : "Configure MCP servers in OpenCode to control ACP session forwarding."
            })];
          }
          const scopeLabel = scope === "codeMode" ? "Code Mode" : "ACP Forward";
          const commitMode = (name, mode) => {
            const next = applyMcpServerMode(allow, deny, name, mode);
            commitSettings({ patch: scope === "codeMode" ? { codeMode: { mcpAllow: next.allow, mcpDeny: next.deny } } : { mcpForward: { allow: next.allow, deny: next.deny } } });
          };
          return rows.map((row) => infoRow({
            title: row.name,
            description: row.description,
            children: () => !row.available ? import_solid_js.createComponent(ui.Button, { variant: "ghost", size: "small", icon: "trash", get disabled() {
              return guiState.settingsSaving;
            }, onClick: () => commitMode(row.name, "default"), children: "Remove" }) : import_solid_js.createComponent(ui.Select, {
              label: `${row.name} (${scopeLabel})`,
              options: MCP_ACCESS_SELECT_OPTIONS,
              value: row.mode,
              get disabled() {
                return guiState.settingsSaving || !row.eligible && row.mode === "default";
              },
              onChange: (mode) => commitMode(row.name, mode)
            })
          }));
        };
        return import_solid_js.createComponent(ui.SettingsLayout, {
          title: "Antigravity",
          description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings. Saved settings take precedence over built-in defaults.",
          actions: [
            import_solid_js.createComponent(ui.Button, { variant: "neutral", size: "small", icon: "refresh", get busy() {
              return guiState.settingsLoading;
            }, get disabled() {
              return guiState.settingsSaving;
            }, onClick: () => {
              fetchSettings(undefined, { silent: false });
            }, children: "Refresh" }),
            import_solid_js.createComponent(ui.Button, { variant: "danger", size: "small", icon: "reset", get disabled() {
              return guiState.settingsSaving || countSettingsOverrides(guiState.settingsSnapshot?.overrides) === 0;
            }, onClick: () => {
              commitSettings({ reset: true });
            }, children: "Reset all" })
          ],
          get children() {
            const snap = guiState.settingsSnapshot;
            if (!snap) {
              return section("Status", () => guiState.settingsError ? infoRow({ title: "Unable to load Antigravity settings", description: guiState.settingsError, children: () => import_solid_js.createComponent(ui.Button, { variant: "neutral", icon: "refresh", onClick: () => {
                fetchSettings(undefined, { silent: false });
              }, children: "Retry" }) }) : infoRow({ title: "Loading Antigravity settings…", description: "Loading Antigravity settings and available MCP servers.", children: () => import_solid_js.createComponent(ui.Loader, { size: "small" }) }));
            }
            const { effective, overrides, quotaBridgeToken: tokenInfo, quotaBridgePort: portInfo } = snap;
            const overrideCount = countSettingsOverrides(overrides);
            const controlsFor = (sec) => AGY_SETTINGS_CONTROL_ROWS.filter((c) => c.section === sec).map((c) => controlRow(c, effective));
            const byId = (id) => controlRow(AGY_SETTINGS_CONTROL_ROWS.find((c) => c.rowId === id), effective);
            const bridgeField = (o) => {
              const errMsg = () => {
                if (o.readOnly || !o.getDraft().trim())
                  return "";
                const r = o.validate(o.getDraft());
                return "message" in r && r.message ? r.message : "";
              };
              return [
                infoRow({
                  id: o.id,
                  title: o.title,
                  description: o.description,
                  children: () => o.readOnly ? import_solid_js.createComponent(ui.TextInput, { label: o.title, ...o.password ? { type: "password" } : {}, value: "", placeholder: o.readOnlyPlaceholder, disabled: true, onInput: () => {} }) : [
                    import_solid_js.createComponent(ui.TextInput, {
                      label: o.title,
                      ...o.password ? { type: "password" } : {},
                      get value() {
                        return o.getDraft();
                      },
                      placeholder: o.placeholder,
                      get disabled() {
                        return guiState.settingsSaving;
                      },
                      get invalid() {
                        return Boolean(errMsg());
                      },
                      onInput: o.setDraft,
                      onSubmit: o.onSave
                    }),
                    import_solid_js.createComponent(ui.Button, { variant: "contrast", size: "small", get disabled() {
                      return guiState.settingsSaving || !o.validate(o.getDraft()).ok;
                    }, onClick: o.onSave, children: "Save" }),
                    ...o.onClear ? [import_solid_js.createComponent(ui.Button, { variant: "neutral", size: "small", get disabled() {
                      return guiState.settingsSaving;
                    }, onClick: o.onClear, children: "Clear" })] : []
                  ]
                }),
                renderQuotaBridgeValidation(errMsg)
              ];
            };
            const sections = [];
            if (guiState.settingsError || guiState.settingsNeedsRefresh || snap.legacyOptionsNotice) {
              sections.push(section("Notice", () => {
                const rows = [];
                if (snap.legacyOptionsNotice)
                  rows.push(infoRow({ title: "Old opencode.json(c) options", description: snap.legacyOptionsNotice }));
                if (guiState.settingsError)
                  rows.push(infoRow({ title: "Settings error", description: guiState.settingsError }));
                if (guiState.settingsNeedsRefresh) {
                  const active = ctx.sessions.current();
                  rows.push(infoRow({
                    title: "Active ACP sessions need refresh",
                    description: "Bridge, MCP, or authentication settings changed. New ACP sessions pick them up automatically; run /agy-refresh for active sessions.",
                    children: () => active ? import_solid_js.createComponent(ui.Button, { variant: "contrast", size: "small", icon: "refresh", onClick: () => {
                      runRefresh(active);
                    }, children: "Refresh active session" }) : undefined
                  }));
                }
                return rows;
              }));
            }
            sections.push(section("Desktop & TUI", () => controlsFor("desktop-tui")), section("Updates", () => [
              ...controlsFor("updates"),
              infoRow({
                id: "agy-updates-check-now",
                title: "Check for updates",
                description: () => updateStatus === "checking" ? "Checking npm for updates…" : updateStatus === "updating" ? "Installing opencode-agy-client update…" : "Check npm for a newer opencode-agy-client release.",
                children: () => import_solid_js.createComponent(ui.Button, { variant: "neutral", size: "small", icon: "refresh", get disabled() {
                  return guiState.updateStatus !== "idle";
                }, onClick: () => {
                  runCheckForUpdates({ manual: true });
                }, children: "Check now" })
              })
            ]), section("Bridges & Authentication", () => controlsFor("bridges")), section("Code Mode MCP Access", () => renderMcpRows("codeMode", snap)), section("ACP MCP Forwarding", () => [byId("mcpForward.enabled"), ...renderMcpRows("mcpForward", snap)]), section("Quota Bridge", () => [
              byId("quotaBridge.enabled"),
              ...bridgeField({
                id: "agy-quota-bridge-port",
                title: "Quota bridge port",
                description: () => formatQuotaBridgePortDescription(portInfo),
                readOnly: portInfo.readOnly,
                readOnlyPlaceholder: portInfo.port > 0 ? String(portInfo.port) : "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT)",
                placeholder: portInfo.port > 0 ? `${portInfo.port} (saved)` : "0 = Auto (OS-assigned)",
                getDraft: currentPortDraft,
                setDraft: (v) => updateGuiState((d) => {
                  d.portDraft = v;
                }),
                validate: validateQuotaBridgePortInput,
                onSave: () => {
                  saveQuotaBridgeField("port");
                }
              }),
              ...bridgeField({
                id: "agy-quota-bridge-token",
                title: "Quota bridge access token",
                description: () => formatQuotaBridgeTokenDescription(tokenInfo),
                readOnly: tokenInfo.readOnly,
                readOnlyPlaceholder: tokenInfo.masked ?? "Read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)",
                placeholder: "Enter new token (32+ chars)",
                password: true,
                getDraft: () => guiState.tokenDraft,
                setDraft: (v) => updateGuiState((d) => {
                  d.tokenDraft = v;
                }),
                validate: validateQuotaBridgeTokenInput,
                onSave: () => {
                  saveQuotaBridgeField("token");
                },
                ...overrides.quotaBridge?.hasTokenOverride === true ? { onClear: () => {
                  commitSettings({ patch: { quotaBridge: { token: null } }, clearTokenDraft: true, successMessage: "Quota bridge token cleared." });
                } } : {}
              })
            ]), section("Reset", () => infoRow({
              id: "agy-settings-reset",
              title: "Reset Antigravity settings",
              description: () => overrideCount > 0 ? `Clear ${overrideCount} saved setting${overrideCount === 1 ? "" : "s"} and revert to built-in defaults.` : "No saved settings; currently using built-in defaults.",
              children: () => import_solid_js.createComponent(ui.Button, { variant: "danger", size: "small", icon: "reset", disabled: guiState.settingsSaving || overrideCount === 0, onClick: () => {
                commitSettings({ reset: true });
              }, children: "Reset all settings" })
            })));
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
        isDisposed: () => disposed || ctx.signal.aborted
      });
    }
    return () => {
      disposed = true;
      quotaSeq.invalidate();
      cancelAutoUpdateCheck?.();
      cancelAutoUpdateCheck = undefined;
      updateGuiState((d) => {
        d.tokenDraft = "";
        d.portDraft = "";
      });
      callStop(stopActiveSettingsSubscription);
      activeSettingsConnection = undefined;
      callStop(stopActiveSubscription);
    };
  }
});

/**
 * Pure helpers behind the Antigravity Rune plugin.
 *
 * Mirrors src/gui-helpers.ts and src/tui-helpers.ts so the Rune settings page, quota pill,
 * dialogs, and validation messages match the TUI and Desktop entries of opencode-agy-client.
 */

var PROVIDER_ID = "agy-client";
var AGY_PLUGIN_ID = "opencode-agy-client";
var AGY_SETTINGS_PAGE_ID = "antigravity";
var QUOTA_BRIDGE_TOKEN_MIN_LENGTH = 32;
var UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

var STATE_CHANGED_EVENT = "rpc." + PROVIDER_ID + ".state_changed";
var QUOTA_UPDATED_EVENT = "rpc." + PROVIDER_ID + ".quota_updated";
var SETTINGS_CHANGED_EVENT = "rpc." + PROVIDER_ID + ".settings_changed";
var SESSION_RESET_EVENT = "rpc." + PROVIDER_ID + ".session_reset";

var AGY_RPC_EVENT_TYPES = {
  quotaUpdated: QUOTA_UPDATED_EVENT,
  stateChanged: STATE_CHANGED_EVENT,
  sessionReset: SESSION_RESET_EVENT,
  settingsChanged: SETTINGS_CHANGED_EVENT,
};

var TOS_DISABLED_PATTERN = /terms of service|account disabled|\btos\b|violation/i;
var COOLDOWN_PAUSE_PATTERN = /cooldown|paused|rate.?limit|429|resource_exhausted/i;
var AGY_TARGET_PATTERN = /^opencode-agy-client(?:@|$)/i;
var AGY_LOCAL_PATH_PATTERN = /(?:^|[\\/])opencode-agy-client$/i;

var BAR_CELLS = 5;
var DIALOG_BAR_CELLS = 10;
var EMPTY_QUOTA_MESSAGE = "No Antigravity quota data available.";

var AUTH_METHODS = ["", "oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"];
var SETTINGS_ERROR_CODES = [
  "token_env_locked",
  "invalid_token",
  "port_env_locked",
  "invalid_port",
  "invalid_auth_method",
  "invalid_input",
  "storage_failed",
];
var TOKEN_SOURCES = ["env", "storage", "none"];
var PORT_SOURCES = ["env", "storage", "default"];
var MCP_TYPES = ["local", "remote", "unknown"];
var MCP_STATUSES = ["connected", "pending", "disabled", "failed", "needs_auth", "unknown"];

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contains(list, value) {
  for (var i = 0; i < list.length; i += 1) {
    if (list[i] === value) return true;
  }
  return false;
}

function normalizeSingleLine(text) {
  var parts = String(text === undefined || text === null ? "" : text).split(/\r?\n/);
  var kept = [];
  for (var i = 0; i < parts.length; i += 1) {
    var trimmed = parts[i].trim();
    if (trimmed !== "") kept.push(trimmed);
  }
  return kept.join(" ");
}

function padStart(text, width) {
  var out = String(text);
  while (out.length < width) out = " " + out;
  return out;
}

function padEnd(text, width) {
  var out = String(text);
  while (out.length < width) out = out + " ";
  return out;
}

function repeatCell(cell, count) {
  var out = "";
  for (var i = 0; i < count; i += 1) out += cell;
  return out;
}

function buildBarCells(pct, cells) {
  var filledCount = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return { filled: repeatCell("\u2588", filledCount), empty: repeatCell("\u2591", cells - filledCount) };
}

function isBlockKind(value) {
  return value === "cooldown" || value === "tos_disabled" || value === "none";
}

function positiveNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseIsoMs(iso) {
  if (typeof iso !== "string" || iso.trim() === "") return undefined;
  var parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parses and sanitizes an array of quota entry objects from an RPC response or event. */
function parseQuotaEntries(raw) {
  if (!Array.isArray(raw)) return [];
  var entries = [];
  for (var i = 0; i < raw.length; i += 1) {
    var item = raw[i];
    if (!isRecord(item)) continue;
    if (typeof item.name !== "string" || typeof item.label !== "string") continue;
    if (typeof item.percentRemaining !== "number" || !Number.isFinite(item.percentRemaining)) continue;
    var entry = { name: item.name, label: item.label, percentRemaining: item.percentRemaining };
    if (typeof item.resetTimeIso === "string") entry.resetTimeIso = item.resetTimeIso;
    entries.push(entry);
  }
  return entries;
}

/** Parses a structured `{ kind, untilMs?, message? }` block state from RPC status or `state_changed`. */
function parseBlockState(raw) {
  if (!isRecord(raw)) return undefined;
  var payload = !isBlockKind(raw.kind) && isRecord(raw.data) ? raw.data : raw;
  if (!isBlockKind(payload.kind)) return undefined;
  var block = { kind: payload.kind };
  if (positiveNumber(payload.untilMs)) block.untilMs = payload.untilMs;
  if (typeof payload.message === "string" && payload.message.trim() !== "") {
    block.message = normalizeSingleLine(payload.message);
  }
  return block;
}

/** Returns true while a cooldown or ToS disable block is actively pausing quota polling. */
function isBlockActive(block, nowMs) {
  if (!block || block.kind === "none") return false;
  if (block.kind === "tos_disabled") return true;
  var now = typeof nowMs === "number" ? nowMs : Date.now();
  if (positiveNumber(block.untilMs)) return now < block.untilMs;
  return true;
}

/**
 * Formats a concise single-line alert for an active cooldown or ToS block, using the block
 * message when present and a kind-specific default otherwise.
 */
function formatBlockAlert(block, nowMs) {
  if (!isRecord(block)) return "";
  var message = typeof block.message === "string" ? normalizeSingleLine(block.message) : "";
  if (message !== "") return message;
  if (block.kind === "tos_disabled") {
    return "Antigravity access is disabled on this account for a Terms of Service violation.";
  }
  if (block.kind === "cooldown") {
    return "Antigravity cooldown active" + formatCompactDuration(block.untilMs, nowMs) + ".";
  }
  return "";
}

/**
 * Describes a cooldown/ToS block start or clear for one toast per transition, or returns
 * undefined when the active-block state did not change.
 */
function formatBlockTransitionNotice(previous, next, nowMs) {
  var now = typeof nowMs === "number" ? nowMs : Date.now();
  var wasBlocked = isBlockActive(previous, now);
  var isBlocked = isBlockActive(next, now);
  if (wasBlocked === isBlocked) return undefined;
  if (isBlocked) {
    return {
      transition: "blocked",
      title: "Antigravity paused",
      message:
        next && next.kind === "tos_disabled"
          ? "Antigravity access is disabled on this account for a Terms of Service violation."
          : "Antigravity quota is paused for a cooldown.",
    };
  }
  return {
    transition: "unblocked",
    title: "Antigravity resumed",
    message: "Antigravity quota requests are running again.",
  };
}

/** Extracts a single-line message from an RPC failure of any shape. */
function formatRpcError(err) {
  var message = "";
  if (isRecord(err)) {
    if (typeof err.message === "string" && err.message.trim() !== "") message = err.message;
    else if (isRecord(err.data) && typeof err.data.message === "string") message = err.data.message;
    else if (typeof err.error === "string") message = err.error;
    else if (typeof err.text === "string") message = err.text;
  } else if (typeof err === "string") {
    message = err;
  }
  var line = normalizeSingleLine(message);
  return line !== "" ? line : "Antigravity request failed.";
}

/**
 * Classifies an RPC failure into structured cooldown/ToS block state, preferring the
 * transport payload's `data.kind` and falling back to message classification.
 */
function extractRpcError(err) {
  var message = formatRpcError(err);
  var data = isRecord(err) && isRecord(err.data) ? err.data : undefined;
  if (data && isBlockKind(data.kind) && data.kind !== "none") {
    var block = { kind: data.kind, message: message };
    if (positiveNumber(data.untilMs)) block.untilMs = data.untilMs;
    return block;
  }
  if (TOS_DISABLED_PATTERN.test(message)) return { kind: "tos_disabled", message: message };
  if (COOLDOWN_PAUSE_PATTERN.test(message)) return { kind: "cooldown", message: message };
  return { kind: "none", message: message };
}

/** Formats a compact remaining duration suffix for an active cooldown (` \u00b7 45s`, ` \u00b7 2m`, ` \u00b7 1h5m`). */
function formatCompactDuration(untilMs, nowMs) {
  if (!Number.isFinite(untilMs)) return "";
  var now = typeof nowMs === "number" ? nowMs : Date.now();
  var remainingMs = untilMs - now;
  if (remainingMs <= 0) return "";
  var totalSec = Math.ceil(remainingMs / 1000);
  if (totalSec < 60) return " \u00b7 " + totalSec + "s";
  var totalMin = Math.ceil(totalSec / 60);
  if (totalMin >= 1440) return " \u00b7 " + Math.floor(totalMin / 1440) + "d" + Math.floor((totalMin % 1440) / 60) + "h";
  if (totalMin >= 60) return " \u00b7 " + Math.floor(totalMin / 60) + "h" + (totalMin % 60) + "m";
  return " \u00b7 " + totalMin + "m";
}

function quotaLevel(pct) {
  if (pct <= 15) return "low";
  if (pct <= 35) return "warn";
  return "ok";
}

function quotaLevelToPillTone(level) {
  if (level === "low") return "danger";
  if (level === "warn") return "warning";
  return "success";
}

function quotaLevelToPillIcon(level) {
  if (level === "low") return "circle-exclamation";
  if (level === "warn") return "warning";
  return "status";
}

function formatBadgeReset(entry, roundedPct, nowMs) {
  if (roundedPct >= 100) return "";
  var resetMs = parseIsoMs(entry.resetTimeIso);
  if (resetMs === undefined) return "";
  var diffMin = Math.floor((resetMs - nowMs) / 60000);
  if (diffMin <= 0) return " \u00b7 now";
  if (diffMin >= 1440) return " \u00b7 " + Math.floor(diffMin / 1440) + "d" + Math.floor((diffMin % 1440) / 60) + "h";
  if (diffMin >= 60) return " \u00b7 " + Math.floor(diffMin / 60) + "h" + (diffMin % 60) + "m";
  return " \u00b7 " + diffMin + "m";
}

function selectModelEntries(entries, modelID) {
  var id = typeof modelID === "string" ? modelID.toLowerCase() : "";
  var i;
  if (id.indexOf("claude") !== -1 || id.indexOf("gpt") !== -1) {
    var gpt = [];
    for (i = 0; i < entries.length; i += 1) {
      var gptText = String(entries[i].label || "") + " " + String(entries[i].name || "");
      if (/claude|gpt/i.test(gptText)) gpt.push(entries[i]);
    }
    return gpt.length > 0 ? gpt : entries;
  }
  if (id.indexOf("gemini") !== -1 || id.indexOf("orchestrator") !== -1) {
    var gemini = [];
    for (i = 0; i < entries.length; i += 1) {
      var geminiText = String(entries[i].label || "") + " " + String(entries[i].name || "");
      if (/gemini/i.test(geminiText)) gemini.push(entries[i]);
    }
    return gemini.length > 0 ? gemini : entries;
  }
  return entries;
}

/** Resolves an active cooldown or ToS block from structured state or fallback alert text. */
function resolveActiveBlockForBadge(alertInput, nowMs) {
  if (!alertInput) return undefined;
  var block = alertInput.block;
  if (block) {
    if (block.kind === "tos_disabled") return { kind: "tos_disabled" };
    if (block.kind === "cooldown" && isBlockActive(block, nowMs)) {
      var active = { kind: "cooldown" };
      if (block.untilMs !== undefined) active.untilMs = block.untilMs;
      return active;
    }
    if (block.kind === "cooldown") return undefined;
  }
  var raw = typeof alertInput.alert === "string" ? normalizeSingleLine(alertInput.alert) : "";
  if (raw === "") return undefined;
  if (TOS_DISABLED_PATTERN.test(raw)) return { kind: "tos_disabled" };
  if (COOLDOWN_PAUSE_PATTERN.test(raw)) return { kind: "cooldown" };
  return undefined;
}

/** Builds the compact capsule badge from the lowest remaining quota bucket. */
function formatQuotaBadge(entries, modelID, nowMs, alertInput) {
  var activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  if (activeBlock && activeBlock.kind === "tos_disabled") {
    return { prefix: "AGY", filled: "", empty: "", pctText: " disabled", resetText: "", level: "low" };
  }
  if (activeBlock && activeBlock.kind === "cooldown") {
    return {
      prefix: "AGY",
      filled: "",
      empty: "",
      pctText: " paused",
      resetText: formatCompactDuration(activeBlock.untilMs, nowMs),
      level: "warn",
    };
  }
  if (!Array.isArray(entries)) return undefined;
  var lowestPct;
  var lowestEntry;
  var selected = selectModelEntries(entries, modelID);
  for (var i = 0; i < selected.length; i += 1) {
    var entry = selected[i];
    if (!entry || typeof entry.percentRemaining !== "number") continue;
    if (!Number.isFinite(entry.percentRemaining)) continue;
    var clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    if (lowestPct === undefined || clamped < lowestPct) {
      lowestPct = clamped;
      lowestEntry = entry;
    }
  }
  if (lowestPct === undefined || lowestEntry === undefined) return undefined;
  var pct = Math.round(lowestPct);
  var cells = buildBarCells(pct, BAR_CELLS);
  return {
    prefix: "AGY ",
    filled: cells.filled,
    empty: cells.empty,
    pctText: " " + pct + "%",
    resetText: formatBadgeReset(lowestEntry, pct, nowMs),
    level: quotaLevel(pct),
  };
}

function formatGuiPillLabel(badge) {
  return badge.prefix.trim() + badge.pctText + badge.resetText;
}

function formatGuiQuotaRowDetail(badge) {
  return badge.pctText.trim() + badge.resetText;
}

/**
 * Builds the ComposerPillView for an `agy-client` session, or undefined when another
 * provider is active. Active cooldown/ToS alerts take priority over cached quota.
 */
function buildComposerPillView(input) {
  if (!input || input.providerID !== PROVIDER_ID) return undefined;
  var nowMs = typeof input.nowMs === "number" ? input.nowMs : Date.now();
  var alertInput = { block: input.block, alert: input.alert };
  var activeBlock = resolveActiveBlockForBadge(alertInput, nowMs);
  var sidebarAlert = formatSidebarAlert(input.alert, input.block, nowMs);
  var quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs, alertInput);
  var idleIcon = input.idleIcon !== undefined ? input.idleIcon : "status";

  var label;
  var icon;
  var tone;
  var quotaDetail;

  if (quotaBadge) {
    label = formatGuiPillLabel(quotaBadge);
    icon = quotaBadge.level === "ok" ? idleIcon : quotaLevelToPillIcon(quotaBadge.level);
    tone = quotaLevelToPillTone(quotaBadge.level);
    quotaDetail = formatGuiQuotaRowDetail(quotaBadge);
  } else if (sidebarAlert || input.hasError) {
    label = "AGY";
    icon = "warning";
    tone = "warning";
    quotaDetail = "unavailable";
  } else if (input.loading) {
    label = "AGY \u2026";
    icon = idleIcon;
    tone = undefined;
    quotaDetail = "loading\u2026";
  } else {
    label = "AGY";
    icon = idleIcon;
    tone = undefined;
    quotaDetail = undefined;
  }

  var rows = [];

  if (sidebarAlert) {
    var alertRow = {
      id: "alert",
      label: sidebarAlert.text,
      icon: sidebarAlert.level === "low" ? "circle-exclamation" : "warning",
      tone: sidebarAlert.level === "low" ? "danger" : "warning",
      kind: "info",
    };
    if (activeBlock && activeBlock.kind === "tos_disabled") alertRow.detail = "ToS";
    else if (activeBlock && activeBlock.kind === "cooldown") {
      alertRow.detail = "paused" + formatCompactDuration(activeBlock.untilMs, nowMs);
    }
    rows.push(alertRow);
  }

  if (Array.isArray(input.entries)) {
    for (var i = 0; i < input.entries.length; i += 1) {
      var entry = input.entries[i];
      if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining)) continue;
      var pct = Math.round(Math.min(100, Math.max(0, entry.percentRemaining)));
      var level = quotaLevel(pct);
      var bucketLabel = (entry.label || entry.name || "Quota").trim();
      rows.push({
        id: "bucket-" + i,
        label: bucketLabel !== "" ? bucketLabel : "Quota",
        icon: quotaLevelToPillIcon(level),
        tone: quotaLevelToPillTone(level),
        percent: pct,
        detail: pct + "%" + formatBadgeReset(entry, pct, nowMs),
        kind: "info",
      });
    }
  }

  if (input.actions) {
    rows.push({
      id: "status",
      label: "Show status",
      icon: "info",
      kind: "action",
      actionId: "status",
      run: input.actions.showStatus,
    });
    rows.push({
      id: "status-verbose",
      label: "Show verbose status",
      icon: "code-lines",
      kind: "action",
      actionId: "statusVerbose",
      run: input.actions.showVerboseStatus,
    });
    var quotaRow = {
      id: "quota",
      label: "Show quota",
      icon: "speed-test",
      kind: "action",
      actionId: "quota",
      run: input.actions.showQuota,
    };
    if (quotaDetail !== undefined) quotaRow.detail = quotaDetail;
    if (tone !== undefined) quotaRow.tone = tone;
    rows.push(quotaRow);
    rows.push({
      id: "refresh",
      label: "Refresh ACP session",
      icon: "refresh",
      kind: "action",
      actionId: "refreshSession",
      run: input.actions.refreshSession,
    });
    if (input.actions.checkForUpdates) {
      if (input.updateAvailable) {
        rows.push({
          id: "update",
          label: "Update available",
          detail: "Install",
          icon: "download",
          tone: "success",
          kind: "action",
          actionId: "checkForUpdates",
          run: input.actions.checkForUpdates,
        });
      } else {
        rows.push({
          id: "update",
          label: "Check for updates",
          icon: "download",
          kind: "action",
          actionId: "checkForUpdates",
          run: input.actions.checkForUpdates,
        });
      }
    }
  }

  var view = { label: label, icon: icon, title: "Antigravity", rows: rows };
  if (tone !== undefined) view.tone = tone;
  return view;
}

function normalizeSidebarAlert(rawAlert, block, nowMs) {
  if (block) {
    if (block.kind === "tos_disabled") {
      var tosText = normalizeSingleLine(
        block.message !== undefined
          ? block.message
          : rawAlert !== undefined
            ? rawAlert
            : "Antigravity access is disabled on this account for a Terms of Service violation.",
      );
      return tosText !== "" ? { level: "low", text: tosText } : undefined;
    }
    if (block.kind === "cooldown") {
      if (!isBlockActive(block, nowMs)) return undefined;
      var cooldownText = normalizeSingleLine(
        block.message !== undefined ? block.message : rawAlert !== undefined ? rawAlert : "Antigravity cooldown active.",
      );
      return cooldownText !== "" ? { level: "warn", text: cooldownText } : undefined;
    }
  }
  var raw = typeof rawAlert === "string" ? normalizeSingleLine(rawAlert) : "";
  if (raw === "") return undefined;
  return { level: "warn", text: raw };
}

/** Formats quota pause/error text for compact pill display and classifies its severity. */
function formatSidebarAlert(rawAlert, block, nowMs) {
  var now = typeof nowMs === "number" ? nowMs : Date.now();
  var alert = normalizeSidebarAlert(rawAlert, block, now);
  if (!alert) return undefined;
  if (alert.text.length > 160) return { level: alert.level, text: alert.text.slice(0, 159).trim() + "\u2026" };
  return alert;
}

function formatResetCountdown(resetMs, nowMs, prefix) {
  var diffMin = Math.floor((resetMs - nowMs) / 60000);
  if (diffMin <= 0) return "resetting";
  if (diffMin >= 1440) return prefix + " " + Math.floor(diffMin / 1440) + "d " + Math.floor((diffMin % 1440) / 60) + "h";
  if (diffMin >= 60) return prefix + " " + Math.floor(diffMin / 60) + "h " + (diffMin % 60) + "m";
  return prefix + " " + diffMin + "m";
}

function formatResetCell(entry, roundedPct, nowMs) {
  var resetMs = parseIsoMs(entry.resetTimeIso);
  if (resetMs !== undefined) return formatResetCountdown(resetMs, nowMs, "resets in");
  if (typeof entry.resetTimeIso === "string" && entry.resetTimeIso.trim() !== "") return entry.resetTimeIso.trim();
  return roundedPct >= 100 ? "full" : "";
}

/** Formats quota entries as an aligned plain-text dialog message with bars, percent and reset. */
function formatQuotaDialogMessage(entries, fallbackText, nowMs) {
  var now = typeof nowMs === "number" ? nowMs : Date.now();
  if (!Array.isArray(entries) || entries.length === 0) {
    var fallback = typeof fallbackText === "string" ? fallbackText.trim() : "";
    return fallback !== "" ? fallback : EMPTY_QUOTA_MESSAGE;
  }
  var rows = [];
  var labelWidth = 0;
  for (var i = 0; i < entries.length; i += 1) {
    var entry = entries[i];
    if (!entry || typeof entry.percentRemaining !== "number" || !Number.isFinite(entry.percentRemaining)) continue;
    var clamped = Math.min(100, Math.max(0, entry.percentRemaining));
    var roundedPct = Math.round(clamped);
    var label = (entry.label || entry.name || "Quota").trim();
    if (label === "") label = "Quota";
    var cells = buildBarCells(roundedPct, DIALOG_BAR_CELLS);
    if (label.length > labelWidth) labelWidth = label.length;
    rows.push({
      label: label,
      bar: cells.filled + cells.empty,
      pct: roundedPct + "%",
      reset: formatResetCell(entry, roundedPct, now),
    });
  }
  if (rows.length === 0) {
    var empty = typeof fallbackText === "string" ? fallbackText.trim() : "";
    return empty !== "" ? empty : EMPTY_QUOTA_MESSAGE;
  }
  var lines = [];
  for (var j = 0; j < rows.length; j += 1) {
    var row = rows[j];
    lines.push(padEnd(row.label, labelWidth) + "  " + row.bar + "  " + padStart(row.pct, 4) + (row.reset !== "" ? "  " + row.reset : ""));
  }
  return lines.join("\n");
}

function parseStringArray(raw) {
  if (!Array.isArray(raw)) return [];
  var out = [];
  var i;
  for (i = 0; i < raw.length; i += 1) {
    if (typeof raw[i] !== "string") continue;
    var trimmed = raw[i].trim();
    if (trimmed === "" || contains(out, trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

function parseQuotaIndicator(raw) {
  if (raw === true || raw === false || raw === "auto") return raw;
  return "auto";
}

function parseAuthMethod(raw) {
  if (typeof raw === "string" && contains(AUTH_METHODS, raw)) return raw;
  return "";
}

function parsePortNumber(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  if (Math.floor(raw) !== raw || raw < 0 || raw > 65535) return undefined;
  return raw;
}

function parseEffectiveSettings(raw) {
  if (!isRecord(raw)) return undefined;
  var tui = isRecord(raw.tui) ? raw.tui : undefined;
  var gui = isRecord(raw.gui) ? raw.gui : undefined;
  var updates = isRecord(raw.updates) ? raw.updates : undefined;
  var codeMode = isRecord(raw.codeMode) ? raw.codeMode : undefined;
  var quotaBridge = isRecord(raw.quotaBridge) ? raw.quotaBridge : undefined;
  var mcpForward = isRecord(raw.mcpForward) ? raw.mcpForward : undefined;
  if (!tui || !gui || !updates || !codeMode || !quotaBridge || !mcpForward) return undefined;
  var port = parsePortNumber(quotaBridge.port);
  return {
    tui: {
      quotaIndicator: parseQuotaIndicator(tui.quotaIndicator),
      sidebar: tui.sidebar !== false,
      commands: tui.commands !== false,
    },
    gui: {
      quotaPill: gui.quotaPill !== false,
      commands: gui.commands !== false,
    },
    updates: { autoCheck: updates.autoCheck !== false },
    codeMode: {
      enabled: codeMode.enabled !== false,
      mcpAllow: parseStringArray(codeMode.mcpAllow),
      mcpDeny: parseStringArray(codeMode.mcpDeny),
    },
    skills: raw.skills !== false,
    worktrees: raw.worktrees !== false,
    quotaBridge: {
      enabled: quotaBridge.enabled !== false,
      port: port === undefined ? 0 : port,
    },
    authMethod: parseAuthMethod(raw.authMethod),
    mcpForward: {
      enabled: mcpForward.enabled === true,
      allow: parseStringArray(mcpForward.allow),
      deny: parseStringArray(mcpForward.deny),
    },
  };
}

function parseSettingsOverrides(raw) {
  if (!isRecord(raw)) return {};
  var out = {};
  if (isRecord(raw.tui)) {
    var tui = {};
    if (raw.tui.quotaIndicator !== undefined) tui.quotaIndicator = parseQuotaIndicator(raw.tui.quotaIndicator);
    if (typeof raw.tui.sidebar === "boolean") tui.sidebar = raw.tui.sidebar;
    if (typeof raw.tui.commands === "boolean") tui.commands = raw.tui.commands;
    if (tui.quotaIndicator !== undefined || tui.sidebar !== undefined || tui.commands !== undefined) out.tui = tui;
  }
  if (isRecord(raw.gui)) {
    var gui = {};
    if (typeof raw.gui.quotaPill === "boolean") gui.quotaPill = raw.gui.quotaPill;
    if (typeof raw.gui.commands === "boolean") gui.commands = raw.gui.commands;
    if (gui.quotaPill !== undefined || gui.commands !== undefined) out.gui = gui;
  }
  if (isRecord(raw.updates) && typeof raw.updates.autoCheck === "boolean") {
    out.updates = { autoCheck: raw.updates.autoCheck };
  }
  if (isRecord(raw.codeMode)) {
    var codeMode = {};
    if (typeof raw.codeMode.enabled === "boolean") codeMode.enabled = raw.codeMode.enabled;
    if (Array.isArray(raw.codeMode.mcpAllow)) codeMode.mcpAllow = parseStringArray(raw.codeMode.mcpAllow);
    if (Array.isArray(raw.codeMode.mcpDeny)) codeMode.mcpDeny = parseStringArray(raw.codeMode.mcpDeny);
    if (codeMode.enabled !== undefined || codeMode.mcpAllow !== undefined || codeMode.mcpDeny !== undefined) {
      out.codeMode = codeMode;
    }
  }
  if (typeof raw.skills === "boolean") out.skills = raw.skills;
  if (typeof raw.worktrees === "boolean") out.worktrees = raw.worktrees;
  if (isRecord(raw.quotaBridge)) {
    var quotaBridge = {};
    if (typeof raw.quotaBridge.enabled === "boolean") quotaBridge.enabled = raw.quotaBridge.enabled;
    var port = parsePortNumber(raw.quotaBridge.port);
    if (port !== undefined && port >= 1) quotaBridge.port = port;
    if (typeof raw.quotaBridge.hasTokenOverride === "boolean") {
      quotaBridge.hasTokenOverride = raw.quotaBridge.hasTokenOverride;
    }
    if (
      quotaBridge.enabled !== undefined ||
      quotaBridge.port !== undefined ||
      quotaBridge.hasTokenOverride !== undefined
    ) {
      out.quotaBridge = quotaBridge;
    }
  }
  if (typeof raw.authMethod === "string" && contains(AUTH_METHODS, raw.authMethod)) out.authMethod = raw.authMethod;
  if (isRecord(raw.mcpForward)) {
    var mcpForward = {};
    if (typeof raw.mcpForward.enabled === "boolean") mcpForward.enabled = raw.mcpForward.enabled;
    if (Array.isArray(raw.mcpForward.allow)) mcpForward.allow = parseStringArray(raw.mcpForward.allow);
    if (Array.isArray(raw.mcpForward.deny)) mcpForward.deny = parseStringArray(raw.mcpForward.deny);
    if (mcpForward.enabled !== undefined || mcpForward.allow !== undefined || mcpForward.deny !== undefined) {
      out.mcpForward = mcpForward;
    }
  }
  return out;
}

function parseAvailableMcpServers(raw) {
  if (!Array.isArray(raw)) return [];
  var result = [];
  for (var i = 0; i < raw.length; i += 1) {
    var item = raw[i];
    if (!isRecord(item) || typeof item.name !== "string" || item.name.trim() === "") continue;
    var type = typeof item.type === "string" && contains(MCP_TYPES, item.type) ? item.type : "unknown";
    var status = typeof item.status === "string" && contains(MCP_STATUSES, item.status) ? item.status : "unknown";
    var server = {
      name: item.name.trim(),
      type: type,
      status: status,
      codeModeEligible: item.codeModeEligible === true,
      forwardEligible: item.forwardEligible === true,
    };
    if (typeof item.disabled === "boolean") server.disabled = item.disabled;
    if (typeof item.codemode === "boolean") server.codemode = item.codemode;
    result.push(server);
  }
  return result;
}

function parseQuotaBridgeTokenInfo(raw) {
  var record = isRecord(raw) ? raw : {};
  var source = typeof record.source === "string" && contains(TOKEN_SOURCES, record.source) ? record.source : "none";
  var info = { configured: record.configured === true, source: source, readOnly: record.readOnly === true };
  if (typeof record.masked === "string" && record.masked.trim() !== "") info.masked = record.masked.trim();
  return info;
}

function parseQuotaBridgePortInfo(raw) {
  var record = isRecord(raw) ? raw : {};
  var source = typeof record.source === "string" && contains(PORT_SOURCES, record.source) ? record.source : "default";
  var port = parsePortNumber(record.port);
  return { port: port === undefined ? 0 : port, source: source, readOnly: record.readOnly === true };
}

/** Parses an `AgyRpc.getSettings` response payload into a sanitized settings snapshot. */
function parseSettingsSnapshot(raw) {
  if (!isRecord(raw)) return undefined;
  var payload = !isRecord(raw.effective) && isRecord(raw.data) ? raw.data : raw;
  var effective = parseEffectiveSettings(payload.effective);
  if (!effective) return undefined;
  var snapshot = {
    effective: effective,
    overrides: parseSettingsOverrides(payload.overrides),
    quotaBridgeToken: parseQuotaBridgeTokenInfo(payload.quotaBridgeToken),
    quotaBridgePort: parseQuotaBridgePortInfo(payload.quotaBridgePort),
    availableMcpServers: parseAvailableMcpServers(payload.availableMcpServers),
    updatedAt: typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) ? payload.updatedAt : Date.now(),
  };
  if (typeof payload.legacyOptionsNotice === "string" && payload.legacyOptionsNotice.trim() !== "") {
    snapshot.legacyOptionsNotice = payload.legacyOptionsNotice.trim();
  }
  return snapshot;
}

/** Parses an `updateSettings`, `resetSettings`, or `settings_changed` payload. */
function parseSettingsChangedEvent(raw) {
  if (!isRecord(raw)) return undefined;
  var payload = !isRecord(raw.effective) && isRecord(raw.data) ? raw.data : raw;
  var snapshot = parseSettingsSnapshot(payload);
  if (!snapshot) return undefined;
  snapshot.requiresRefresh = payload.requiresRefresh === true;
  snapshot.changedKeys = parseStringArray(payload.changedKeys);
  return snapshot;
}

function describeAvailableMcpServer(server, scope) {
  var parts = [server.type, server.status];
  if (server.disabled === true) parts.push("disabled in config");
  if (scope === "codeMode") {
    if (server.codemode === false) parts.push("disabled by codemode: false");
    else if (!server.codeModeEligible) parts.push("requires a local stdio server");
  } else if (!server.forwardEligible) {
    parts.push("not available for forwarding");
  }
  return parts.join(" \u00b7 ");
}

/** Builds the combined MCP server rows for Code Mode or ACP MCP forwarding. */
function buildMcpServerRows(availableServers, allow, deny, scope) {
  var rows = [];
  var seen = [];
  var i;
  if (Array.isArray(availableServers)) {
    for (i = 0; i < availableServers.length; i += 1) {
      var server = availableServers[i];
      var name = typeof server.name === "string" ? server.name.trim() : "";
      if (name === "" || contains(seen, name)) continue;
      seen.push(name);
      var mode = contains(deny, name) ? "deny" : contains(allow, name) ? "allow" : "default";
      rows.push({
        name: name,
        mode: mode,
        available: true,
        eligible: scope === "codeMode" ? server.codeModeEligible === true : server.forwardEligible === true,
        description: describeAvailableMcpServer(server, scope),
      });
    }
  }
  var all = [];
  for (i = 0; i < allow.length; i += 1) if (!contains(all, allow[i])) all.push(allow[i]);
  for (i = 0; i < deny.length; i += 1) if (!contains(all, deny[i])) all.push(deny[i]);
  for (i = 0; i < all.length; i += 1) {
    var rawName = all[i];
    var trimmed = typeof rawName === "string" ? rawName.trim() : "";
    if (trimmed === "" || contains(seen, trimmed)) continue;
    seen.push(trimmed);
    var orphanMode = contains(deny, trimmed) ? "deny" : "allow";
    rows.push({
      name: trimmed,
      mode: orphanMode,
      available: false,
      eligible: false,
      description: "Configured in " + orphanMode + " list (not currently in OpenCode MCP config)",
    });
  }
  return rows;
}

/** Computes updated deduplicated allow and deny arrays after changing one server's mode. */
function applyMcpServerMode(allow, deny, serverName, mode) {
  var target = typeof serverName === "string" ? serverName.trim() : "";
  var nextAllow = [];
  var nextDeny = [];
  var i;
  for (i = 0; i < allow.length; i += 1) {
    var allowed = typeof allow[i] === "string" ? allow[i].trim() : "";
    if (allowed !== "" && allowed !== target && !contains(nextAllow, allowed)) nextAllow.push(allowed);
  }
  for (i = 0; i < deny.length; i += 1) {
    var denied = typeof deny[i] === "string" ? deny[i].trim() : "";
    if (denied !== "" && denied !== target && !contains(nextDeny, denied)) nextDeny.push(denied);
  }
  if (target !== "") {
    if (mode === "allow") nextAllow.push(target);
    if (mode === "deny") nextDeny.push(target);
  }
  return { allow: nextAllow, deny: nextDeny };
}

/** Formats the masked token status description without ever exposing a raw secret. */
function describeQuotaBridgeToken(tokenInfo) {
  var maskedText = tokenInfo.masked ? " (" + tokenInfo.masked + ")" : "";
  if (tokenInfo.readOnly) {
    return (
      "Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_TOKEN" +
      maskedText +
      ". Read-only; unset the environment variable to manage the token here."
    );
  }
  if (tokenInfo.configured && tokenInfo.source === "storage") {
    return (
      "Saved token" +
      maskedText +
      ". Enter a new token (at least " +
      QUOTA_BRIDGE_TOKEN_MIN_LENGTH +
      " characters) to replace it, or clear it below."
    );
  }
  return (
    "No fixed token set (using a temporary per-session token). Enter at least " +
    QUOTA_BRIDGE_TOKEN_MIN_LENGTH +
    " characters to set one."
  );
}

/** Formats Quota Bridge port metadata for settings display. 0 means an automatic port. */
function describeQuotaBridgePort(portInfo) {
  var shownPort = portInfo.port > 0 ? String(portInfo.port) : "Auto (OS-assigned)";
  if (portInfo.readOnly) {
    return (
      "Set by environment variable OPENCODE_AGY_QUOTA_BRIDGE_PORT (" +
      shownPort +
      "). Read-only; unset the environment variable to manage the port here."
    );
  }
  if (portInfo.source === "storage") {
    return "Fixed localhost port " + shownPort + ". Enter a new port from 1 to 65535, or 0 to use Auto.";
  }
  return "Automatic localhost port. Enter a number from 1 to 65535 to set a fixed port, or 0 for Auto.";
}

/** Validates a user-entered Quota Bridge port, where empty or 0 clears the override back to Auto. */
function validateQuotaBridgePortInput(raw) {
  var trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed === "" || trimmed === "0") return { ok: true, port: null };
  var parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || Math.floor(parsed) !== parsed || parsed < 1 || parsed > 65535) {
    return { ok: false, message: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto)." };
  }
  return { ok: true, port: parsed };
}

/** Validates a user-entered Quota Bridge token before sending it to `updateSettings`. */
function validateQuotaBridgeToken(raw) {
  var text = typeof raw === "string" ? raw : "";
  if (text !== text.trim()) {
    return { ok: false, message: "Quota Bridge token must not contain leading or trailing whitespace." };
  }
  if (text.length < QUOTA_BRIDGE_TOKEN_MIN_LENGTH) {
    return {
      ok: false,
      message: "Quota Bridge token must be at least " + QUOTA_BRIDGE_TOKEN_MIN_LENGTH + " characters.",
    };
  }
  return { ok: true, token: text };
}

function extractSettingsErrorCode(err) {
  if (!isRecord(err)) return undefined;
  var code = isRecord(err.data) ? err.data.code : err.code;
  return typeof code === "string" && contains(SETTINGS_ERROR_CODES, code) ? code : undefined;
}

/** Formats a `settings_error` or RPC failure into a concise single-line message. */
function formatSettingsError(err) {
  var code = extractSettingsErrorCode(err);
  var rawDataMsg = isRecord(err) && isRecord(err.data) && typeof err.data.message === "string"
    ? normalizeSingleLine(err.data.message)
    : "";
  var rawErrMsg = isRecord(err) && typeof err.message === "string" ? normalizeSingleLine(err.message) : "";
  if (rawDataMsg === "" && rawErrMsg === "") {
    if (code === "token_env_locked") return "Quota bridge token is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_TOKEN).";
    if (code === "invalid_token") {
      return "Quota bridge token must be at least " + QUOTA_BRIDGE_TOKEN_MIN_LENGTH + " characters.";
    }
    if (code === "port_env_locked") return "Quota bridge port is read-only (set via OPENCODE_AGY_QUOTA_BRIDGE_PORT).";
    if (code === "invalid_port") return "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).";
    if (code === "invalid_auth_method") return "Invalid authentication method.";
  }
  var message = rawDataMsg !== "" ? rawDataMsg : formatRpcError(err);
  if (code === "token_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_TOKEN/i.test(message)) {
    return message + " (OPENCODE_AGY_QUOTA_BRIDGE_TOKEN)";
  }
  if (code === "port_env_locked" && !/OPENCODE_AGY_QUOTA_BRIDGE_PORT/i.test(message)) {
    return message + " (OPENCODE_AGY_QUOTA_BRIDGE_PORT)";
  }
  return message;
}

/** Counts active persisted setting overrides across all sections. */
function countSettingsOverrides(overrides) {
  if (!overrides) return 0;
  var count = 0;
  if (overrides.tui) {
    if (overrides.tui.quotaIndicator !== undefined) count += 1;
    if (overrides.tui.sidebar !== undefined) count += 1;
    if (overrides.tui.commands !== undefined) count += 1;
  }
  if (overrides.gui) {
    if (overrides.gui.quotaPill !== undefined) count += 1;
    if (overrides.gui.commands !== undefined) count += 1;
  }
  if (overrides.updates && overrides.updates.autoCheck !== undefined) count += 1;
  if (overrides.codeMode) {
    if (overrides.codeMode.enabled !== undefined) count += 1;
    if (overrides.codeMode.mcpAllow !== undefined) count += 1;
    if (overrides.codeMode.mcpDeny !== undefined) count += 1;
  }
  if (overrides.skills !== undefined) count += 1;
  if (overrides.worktrees !== undefined) count += 1;
  if (overrides.quotaBridge) {
    if (overrides.quotaBridge.enabled !== undefined) count += 1;
    if (overrides.quotaBridge.port !== undefined) count += 1;
    if (overrides.quotaBridge.hasTokenOverride === true) count += 1;
  }
  if (overrides.authMethod !== undefined) count += 1;
  if (overrides.mcpForward) {
    if (overrides.mcpForward.enabled !== undefined) count += 1;
    if (overrides.mcpForward.allow !== undefined) count += 1;
    if (overrides.mcpForward.deny !== undefined) count += 1;
  }
  return count;
}

function hasAnySettingsOverride(overrides) {
  return countSettingsOverrides(overrides) > 0;
}

/**
 * Unwraps an RPC `ServerResponse`: the `output` of a JSON success, or a structured
 * `{ type, message, data }` error carrying `quota_failed` / `settings_error` details.
 */
function unwrapRpcPayload(method, response) {
  var type = "rpc." + method;
  if (!isRecord(response)) {
    throw { type: type, message: "Antigravity request failed." };
  }
  var body = isRecord(response.json) ? response.json : undefined;
  if (response.ok === true && body) {
    if (body.output !== undefined) return body.output;
    if (isRecord(body.data) && typeof body.type !== "string") return body.data;
  }
  var message = "";
  var data;
  if (body) {
    if (typeof body.message === "string") message = body.message;
    if (isRecord(body.data)) {
      data = body.data;
      if (message === "" && typeof data.message === "string") message = data.message;
    }
    if (typeof body.type === "string") type = body.type;
  }
  if (message === "" && typeof response.text === "string") message = normalizeSingleLine(response.text);
  if (message === "" && typeof response.error === "string") message = response.error;
  var error = { type: type, message: message !== "" ? message : "Antigravity request failed." };
  if (data !== undefined) error.data = data;
  if (typeof response.status === "number") error.status = response.status;
  throw error;
}

/** Returns true when automatic checks are enabled and the 24-hour window has elapsed. */
function shouldRunAutoUpdateCheck(prefs, nowMs, intervalMs) {
  if (prefs && prefs.autoCheck === false) return false;
  var now = typeof nowMs === "number" ? nowMs : Date.now();
  var interval = typeof intervalMs === "number" ? intervalMs : UPDATE_CHECK_INTERVAL_MS;
  var lastCheckedAt = prefs ? prefs.lastCheckedAt : undefined;
  if (typeof lastCheckedAt === "number" && Number.isFinite(lastCheckedAt) && lastCheckedAt > 0) {
    if (now - lastCheckedAt < interval) return false;
  }
  return true;
}

function extractPluginList(plugins) {
  if (Array.isArray(plugins)) return plugins;
  if (isRecord(plugins) && Array.isArray(plugins.data)) return plugins.data;
  return [];
}

function matchesAgyPluginEntry(entry) {
  if (entry.id === AGY_PLUGIN_ID) return true;
  var source = isRecord(entry.source) ? entry.source : undefined;
  var target = source && typeof source.target === "string" ? source.target.trim() : typeof entry.target === "string" ? entry.target.trim() : "";
  if (target !== "" && AGY_TARGET_PATTERN.test(target)) return true;
  var localPath = source && typeof source.path === "string" ? source.path.trim() : "";
  var trimmedPath = localPath;
  while (trimmedPath.length > 1 && (trimmedPath.slice(-1) === "/" || trimmedPath.slice(-1) === "\\")) {
    trimmedPath = trimmedPath.slice(0, -1);
  }
  return trimmedPath !== "" && AGY_LOCAL_PATH_PATTERN.test(trimmedPath);
}

/**
 * Resolves how opencode-agy-client is installed from `Plugins.ListAsync`,
 * `Plugins.CheckUpdatesAsync`, or Desktop-style plugin list output.
 */
function findAgyPluginInfo(plugins) {
  var list = extractPluginList(plugins);
  for (var i = 0; i < list.length; i += 1) {
    var entry = list[i];
    if (!isRecord(entry) || !matchesAgyPluginEntry(entry)) continue;
    var source = isRecord(entry.source) ? entry.source : undefined;
    var sourceType = source && typeof source.type === "string" && source.type.trim() !== ""
      ? source.type.trim()
      : typeof entry.source === "string" && entry.source.trim() !== ""
        ? entry.source.trim()
        : undefined;
    var target = source && typeof source.target === "string" ? source.target.trim() : typeof entry.target === "string" ? entry.target.trim() : "";
    var version = source && typeof source.version === "string" && source.version.trim() !== ""
      ? source.version.trim()
      : typeof entry.version === "string" && entry.version.trim() !== ""
        ? entry.version.trim()
        : undefined;
    if (sourceType === "package" && target !== "") {
      var info = { kind: "package", target: target, outdated: false };
      if (version !== undefined) info.version = version;
      if (source && source.outdated === true) info.outdated = true;
      if (entry.outdated === true) info.outdated = true;
      if (source && source.updating === true) info.updating = true;
      if (entry.updating === true) info.updating = true;
      return info;
    }
    if (sourceType === "local") {
      var localPath = source && typeof source.path === "string" && source.path.trim() !== "" ? source.path.trim() : undefined;
      if (localPath === undefined && typeof entry.target === "string" && entry.target !== "") localPath = entry.target;
      var local = { kind: "local" };
      if (localPath !== undefined) local.path = localPath;
      return local;
    }
    if (sourceType === "package") {
      return { kind: "package", target: AGY_PLUGIN_ID, outdated: entry.outdated === true };
    }
    var other = { kind: "other" };
    if (sourceType !== undefined) other.sourceType = sourceType;
    return other;
  }
  return { kind: "not_found" };
}

function formatUpdateAvailableMessage(version) {
  return version
    ? "An update is available for " + AGY_PLUGIN_ID + " (current: " + version + ")."
    : "An update is available for " + AGY_PLUGIN_ID + ".";
}

/** Formats the background update notice with the command that installs the update. */
function formatUpdateAvailableHintMessage(version) {
  return (
    formatUpdateAvailableMessage(version) +
    " Run Antigravity: Check for updates, or open Settings > Antigravity, to install it."
  );
}

function formatUpToDateMessage(version) {
  return version
    ? AGY_PLUGIN_ID + " is up to date (" + version + ")."
    : AGY_PLUGIN_ID + " is up to date.";
}

function formatLocalInstallMessage(localPath) {
  return localPath
    ? AGY_PLUGIN_ID +
        " is installed from a local path (" +
        localPath +
        "). Replace the checkout or install the npm package to receive updates."
    : AGY_PLUGIN_ID + " is installed from a local path. Install the npm package to receive updates.";
}

var TUI_QUOTA_INDICATOR_OPTIONS = [
  { value: "auto", label: "Auto (hide when opencode-quota is active)" },
  { value: "true", label: "Always show" },
  { value: "false", label: "Hidden" },
];

var AUTH_METHOD_OPTIONS = [
  { value: "", label: "Default (auto)" },
  { value: "oauth-personal", label: "OAuth Personal (oauth-personal)" },
  { value: "oauth-business", label: "OAuth Business (oauth-business)" },
  { value: "gemini-api-key", label: "Gemini API Key (gemini-api-key)" },
  { value: "agent-platform", label: "Agent Platform (agent-platform)" },
];

var MCP_ACCESS_SELECT_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "allow", label: "Allow" },
  { value: "deny", label: "Deny" },
];

var AGY_SETTINGS_SEARCH_ENTRIES = [
  {
    id: AGY_SETTINGS_PAGE_ID,
    title: "Antigravity",
    description: "Configure Antigravity UI, integrations, MCP server access, and local quota bridge settings",
    keywords: "antigravity agy acp plugin settings",
  },
  {
    id: "agy-gui-quota-pill",
    title: "Desktop quota pill",
    description: "Show the Antigravity quota and status pill above the composer in OpenCode Desktop",
    keywords: "antigravity agy gui desktop quota pill composer badge",
  },
  {
    id: "agy-gui-commands",
    title: "Desktop command palette actions",
    description: "Register Antigravity status, quota, refresh, and update actions in the Desktop command palette",
    keywords: "antigravity agy gui desktop commands palette",
  },
  {
    id: "agy-tui-quota-indicator",
    title: "TUI quota badge",
    description: "Control the Antigravity quota badge in the TUI prompt footer",
    keywords: "antigravity agy tui quota indicator footer badge auto",
  },
  {
    id: "agy-tui-sidebar",
    title: "TUI sidebar quota panel",
    description: "Show Antigravity quota groups and alerts in the TUI sidebar",
    keywords: "antigravity agy tui sidebar quota panel",
  },
  {
    id: "agy-tui-commands",
    title: "TUI command palette actions",
    description: "Register Antigravity commands in the TUI command palette",
    keywords: "antigravity agy tui commands palette",
  },
  {
    id: "agy-updates-auto-check",
    title: "Automatic update checks",
    description: "Check for opencode-agy-client npm package updates every 24 hours",
    keywords: "antigravity agy updates auto check 24h npm",
  },
  {
    id: "agy-updates-check-now",
    title: "Check for updates",
    description: "Check npm for a newer opencode-agy-client release and install if available",
    keywords: "antigravity agy update upgrade version check now",
  },
  {
    id: "agy-bridge-code-mode",
    title: "Code Mode bridge",
    description: "Expose the read-only Code Mode MCP server to Antigravity sessions",
    keywords: "antigravity agy bridge codemode code mode mcp",
  },
  {
    id: "agy-bridge-skills",
    title: "Skills bridge",
    description: "Expose the read-only opencode-skill MCP server for OpenCode skills",
    keywords: "antigravity agy bridge skills opencode-skill mcp",
  },
  {
    id: "agy-bridge-worktrees",
    title: "Worktrees bridge",
    description: "Expose the opencode-worktree MCP server for git worktree management",
    keywords: "antigravity agy bridge worktrees git opencode-worktree mcp",
  },
  {
    id: "agy-bridge-auth-method",
    title: "Fallback authentication method",
    description: "Authentication method passed to agy acp when no explicit account login is configured",
    keywords: "antigravity agy auth authentication oauth gemini-api-key agent-platform",
  },
  {
    id: "agy-codemode-mcp",
    title: "Code Mode MCP access",
    description: "Choose which read-only OpenCode MCP servers are allowed or denied in Code Mode",
    keywords: "antigravity agy codemode mcpAllow mcpDeny allowlist denylist mcp servers",
  },
  {
    id: "agy-mcp-forward-enabled",
    title: "Enable MCP forwarding",
    description: "Forward opt-in OpenCode MCP servers directly to Antigravity ACP sessions",
    keywords: "antigravity agy mcpForward mcp forwarding allow deny acp",
  },
  {
    id: "agy-quota-bridge-enabled",
    title: "Enable local quota bridge",
    description: "Expose Antigravity quota on localhost (127.0.0.1) for tools like opencode-quota",
    keywords: "antigravity agy quotaBridge quota bridge http opencode-quota",
  },
  {
    id: "agy-quota-bridge-token",
    title: "Quota bridge access token",
    description: "Manage the optional fixed access token for the local quota bridge",
    keywords: "antigravity agy quotaBridge token secret bearer auth",
  },
  {
    id: "agy-quota-bridge-port",
    title: "Quota bridge port",
    description: "Use a fixed localhost port (1 to 65535) for the local quota bridge, or an automatic localhost port",
    keywords: "antigravity agy quotaBridge port localhost http fixed auto",
  },
  {
    id: "agy-settings-reset",
    title: "Reset Antigravity settings",
    description: "Clear saved settings and revert to defaults",
    keywords: "antigravity agy reset defaults saved clear",
  },
];

function quotaIndicatorToSelectValue(value) {
  if (value === true) return "true";
  if (value === false) return "false";
  return "auto";
}

function selectValueToQuotaIndicator(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  return "auto";
}

module.exports = {
  PROVIDER_ID: PROVIDER_ID,
  AGY_PLUGIN_ID: AGY_PLUGIN_ID,
  AGY_SETTINGS_PAGE_ID: AGY_SETTINGS_PAGE_ID,
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH: QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  UPDATE_CHECK_INTERVAL_MS: UPDATE_CHECK_INTERVAL_MS,
  STATE_CHANGED_EVENT: STATE_CHANGED_EVENT,
  QUOTA_UPDATED_EVENT: QUOTA_UPDATED_EVENT,
  SETTINGS_CHANGED_EVENT: SETTINGS_CHANGED_EVENT,
  SESSION_RESET_EVENT: SESSION_RESET_EVENT,
  AGY_RPC_EVENT_TYPES: AGY_RPC_EVENT_TYPES,
  AGY_SETTINGS_SEARCH_ENTRIES: AGY_SETTINGS_SEARCH_ENTRIES,
  TUI_QUOTA_INDICATOR_OPTIONS: TUI_QUOTA_INDICATOR_OPTIONS,
  AUTH_METHOD_OPTIONS: AUTH_METHOD_OPTIONS,
  MCP_ACCESS_SELECT_OPTIONS: MCP_ACCESS_SELECT_OPTIONS,
  isRecord: isRecord,
  normalizeSingleLine: normalizeSingleLine,
  parseQuotaEntries: parseQuotaEntries,
  parseBlockState: parseBlockState,
  isBlockActive: isBlockActive,
  extractRpcError: extractRpcError,
  formatRpcError: formatRpcError,
  formatCompactDuration: formatCompactDuration,
  quotaLevel: quotaLevel,
  buildComposerPillView: buildComposerPillView,
  formatQuotaDialogMessage: formatQuotaDialogMessage,
  parseSettingsSnapshot: parseSettingsSnapshot,
  parseSettingsChangedEvent: parseSettingsChangedEvent,
  describeAvailableMcpServer: describeAvailableMcpServer,
  buildMcpServerRows: buildMcpServerRows,
  applyMcpServerMode: applyMcpServerMode,
  describeQuotaBridgeToken: describeQuotaBridgeToken,
  describeQuotaBridgePort: describeQuotaBridgePort,
  validateQuotaBridgeToken: validateQuotaBridgeToken,
  validateQuotaBridgePortInput: validateQuotaBridgePortInput,
  formatSettingsError: formatSettingsError,
  countSettingsOverrides: countSettingsOverrides,
  hasAnySettingsOverride: hasAnySettingsOverride,
  unwrapRpcPayload: unwrapRpcPayload,
  shouldRunAutoUpdateCheck: shouldRunAutoUpdateCheck,
  findAgyPluginInfo: findAgyPluginInfo,
  formatBlockAlert: formatBlockAlert,
  formatBlockTransitionNotice: formatBlockTransitionNotice,
  formatUpdateAvailableMessage: formatUpdateAvailableMessage,
  formatUpdateAvailableHintMessage: formatUpdateAvailableHintMessage,
  formatUpToDateMessage: formatUpToDateMessage,
  formatLocalInstallMessage: formatLocalInstallMessage,
  quotaIndicatorToSelectValue: quotaIndicatorToSelectValue,
  selectValueToQuotaIndicator: selectValueToQuotaIndicator,
};

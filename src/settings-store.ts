import { isKnownAcpAuthMethod } from "./binary.js";
import {
  buildForwardedMcpServers,
  resolveCodeModeMcpTargets,
  type CodeModeOptions,
  type McpForwardOptions,
} from "./code-mode-config.js";
import {
  isValidQuotaBridgePort,
  isValidQuotaBridgeToken,
  QUOTA_BRIDGE_PORT_ENV,
  QUOTA_BRIDGE_TOKEN_ENV,
} from "./quota-bridge.js";
import type {
  AgyAuthMethodSetting,
  AgyAvailableMcpServer,
  AgyAvailableMcpServerStatus,
  AgyAvailableMcpServerType,
  AgyEffectiveSettings,
  AgyQuotaBridgePortInfo,
  AgyQuotaBridgeTokenInfo,
  AgyQuotaIndicatorSetting,
  AgyResetSettingsInput,
  AgySettingsErrorCode,
  AgySettingsOverrides,
  AgySettingsSection,
  AgyUpdateSettingsInput,
} from "./rpc.js";
import { QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "./rpc-events.js";

export const SETTINGS_STORAGE_KEY = "opencode-agy-client:settings:v1";
export const SETTINGS_MIGRATED_STORAGE_KEY = "opencode-agy-client:settings-migrated:v1";

const INTERNAL_MCP_SERVER_NAMES = new Set([
  "code",
  "opencode",
  "opencode-code-mode",
  "opencode-skill",
  "opencode-subagent",
  "opencode-delegate",
  "opencode-worktree",
]);

type SettingFieldKind = "boolean" | "quotaIndicator" | "stringList" | "authMethod" | "port";

interface SettingFieldSpec {
  readonly key: string;
  readonly section: AgySettingsSection;
  readonly field?: string;
  readonly kind: SettingFieldKind;
  readonly requiresRefresh?: boolean;
}

const SETTING_FIELDS: readonly SettingFieldSpec[] = [
  { key: "tui.quotaIndicator", section: "tui", field: "quotaIndicator", kind: "quotaIndicator" },
  { key: "tui.sidebar", section: "tui", field: "sidebar", kind: "boolean" },
  { key: "tui.commands", section: "tui", field: "commands", kind: "boolean" },
  { key: "gui.quotaPill", section: "gui", field: "quotaPill", kind: "boolean" },
  { key: "gui.commands", section: "gui", field: "commands", kind: "boolean" },
  { key: "updates.autoCheck", section: "updates", field: "autoCheck", kind: "boolean" },
  { key: "codeMode.enabled", section: "codeMode", field: "enabled", kind: "boolean", requiresRefresh: true },
  { key: "codeMode.mcpAllow", section: "codeMode", field: "mcpAllow", kind: "stringList", requiresRefresh: true },
  { key: "codeMode.mcpDeny", section: "codeMode", field: "mcpDeny", kind: "stringList", requiresRefresh: true },
  { key: "skills", section: "skills", kind: "boolean", requiresRefresh: true },
  { key: "worktrees", section: "worktrees", kind: "boolean", requiresRefresh: true },
  { key: "quotaBridge.enabled", section: "quotaBridge", field: "enabled", kind: "boolean" },
  { key: "quotaBridge.port", section: "quotaBridge", field: "port", kind: "port" },
  { key: "authMethod", section: "authMethod", kind: "authMethod", requiresRefresh: true },
  { key: "mcpForward.enabled", section: "mcpForward", field: "enabled", kind: "boolean", requiresRefresh: true },
  { key: "mcpForward.allow", section: "mcpForward", field: "allow", kind: "stringList", requiresRefresh: true },
  { key: "mcpForward.deny", section: "mcpForward", field: "deny", kind: "stringList", requiresRefresh: true },
];

const VALID_SECTIONS = new Set<AgySettingsSection>(SETTING_FIELDS.map((s) => s.section));
const NESTED_SECTIONS = new Set<AgySettingsSection>(SETTING_FIELDS.filter((s) => s.field).map((s) => s.section));
const FIELD_BY_KEY = new Map(SETTING_FIELDS.map((s) => [s.key, s]));
const FIELDS_BY_SECTION = new Map<AgySettingsSection, SettingFieldSpec[]>();
for (const spec of SETTING_FIELDS) {
  const list = FIELDS_BY_SECTION.get(spec.section) ?? [];
  list.push(spec);
  FIELDS_BY_SECTION.set(spec.section, list);
}

export const REFRESH_REQUIRED_SETTING_KEYS = new Set(SETTING_FIELDS.filter((s) => s.requiresRefresh).map((s) => s.key));

export interface StoredSettingsOverrides {
  tui?: { quotaIndicator?: AgyQuotaIndicatorSetting; sidebar?: boolean; commands?: boolean };
  gui?: { quotaPill?: boolean; commands?: boolean };
  updates?: { autoCheck?: boolean };
  codeMode?: { enabled?: boolean; mcpAllow?: string[]; mcpDeny?: string[] };
  skills?: boolean;
  worktrees?: boolean;
  quotaBridge?: { enabled?: boolean; port?: number; token?: string };
  authMethod?: AgyAuthMethodSetting;
  mcpForward?: { enabled?: boolean; allow?: string[]; deny?: string[] };
}

/** Built-in defaults used whenever `ctx.storage` holds no override for a field. */
export const DEFAULT_EFFECTIVE_SETTINGS: AgyEffectiveSettings = {
  tui: { quotaIndicator: "auto", sidebar: true, commands: true },
  gui: { quotaPill: true, commands: true },
  updates: { autoCheck: true },
  codeMode: { enabled: true, mcpAllow: [], mcpDeny: [] },
  skills: true,
  worktrees: true,
  quotaBridge: { enabled: true, port: 0 },
  authMethod: "",
  mcpForward: { enabled: true, allow: [], deny: [] },
};

type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: AgySettingsErrorCode; readonly message: string };

export type OverridesMutationResult =
  | { readonly ok: true; readonly next: StoredSettingsOverrides }
  | { readonly ok: false; readonly code: AgySettingsErrorCode; readonly message: string };

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) seen.add(item.trim());
  }
  return [...seen];
}

function normalizeAuthMethodValue(raw: unknown): AgyAuthMethodSetting | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  return isKnownAcpAuthMethod(trimmed) ? (trimmed as AgyAuthMethodSetting) : undefined;
}

const isQuotaIndicator = (raw: unknown): raw is AgyQuotaIndicatorSetting => raw === "auto" || typeof raw === "boolean";
const normalizeStoredPort = (raw: unknown): number | undefined =>
  isValidQuotaBridgePort(raw) && raw >= 1 ? raw : undefined;
const maskSecretToken = (token: string): string => (token.length >= 16 ? `••••••••${token.slice(-4)}` : "••••••••");
const err = (code: AgySettingsErrorCode, message: string): { readonly ok: false; readonly code: AgySettingsErrorCode; readonly message: string } => ({
  ok: false,
  code,
  message,
});

function readSpec(obj: Record<string, any>, spec: SettingFieldSpec): unknown {
  if (!spec.field) return obj[spec.section];
  const group = obj[spec.section];
  return isPlainRecord(group) ? group[spec.field] : undefined;
}

function writeSpec(obj: Record<string, any>, spec: SettingFieldSpec, value: unknown): void {
  if (!spec.field) {
    obj[spec.section] = value;
    return;
  }
  if (!isPlainRecord(obj[spec.section])) obj[spec.section] = {};
  obj[spec.section][spec.field] = value;
}

const cloneSpec = (spec: SettingFieldSpec, value: unknown): unknown =>
  spec.kind === "stringList" && Array.isArray(value) ? [...value] : value;

function sanitizeSpec(spec: SettingFieldSpec, raw: unknown): unknown {
  switch (spec.kind) {
    case "boolean":
      return typeof raw === "boolean" ? raw : undefined;
    case "quotaIndicator":
      return isQuotaIndicator(raw) ? raw : undefined;
    case "stringList":
      return Array.isArray(raw) ? normalizeStringList(raw) : undefined;
    case "authMethod":
      return normalizeAuthMethodValue(raw);
    case "port":
      return normalizeStoredPort(raw);
  }
}

function validatePatchSpec(spec: SettingFieldSpec, raw: unknown): ValidationResult<unknown> {
  switch (spec.kind) {
    case "boolean":
      return typeof raw === "boolean" ? { ok: true, value: raw } : err("invalid_input", `${spec.key} must be a boolean.`);
    case "quotaIndicator":
      return isQuotaIndicator(raw)
        ? { ok: true, value: raw }
        : err("invalid_input", `${spec.key} must be "auto", true, or false.`);
    case "stringList":
      return Array.isArray(raw)
        ? { ok: true, value: normalizeStringList(raw) }
        : err("invalid_input", `${spec.key} must be an array of server names.`);
    case "authMethod": {
      const normalized = normalizeAuthMethodValue(raw);
      return normalized !== undefined
        ? { ok: true, value: normalized }
        : err(
            "invalid_auth_method",
            'authMethod must be "", "oauth-personal", "oauth-business", "gemini-api-key", or "agent-platform".',
          );
    }
    case "port": {
      const port = normalizeStoredPort(raw);
      return port !== undefined
        ? { ok: true, value: port }
        : err("invalid_port", "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).");
    }
  }
}

function copyOverrides(raw: unknown, sanitize: boolean): Record<string, any> {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    const val = readSpec(raw, spec);
    const next = sanitize ? sanitizeSpec(spec, val) : val;
    if (next !== undefined) writeSpec(out, spec, cloneSpec(spec, next));
  }
  return out;
}

export function sanitizeStoredOverrides(raw: unknown): StoredSettingsOverrides {
  const out = copyOverrides(raw, true);
  if (isPlainRecord(raw) && isPlainRecord(raw.quotaBridge) && isValidQuotaBridgeToken(raw.quotaBridge.token)) {
    (out.quotaBridge ??= {}).token = raw.quotaBridge.token;
  }
  return out as StoredSettingsOverrides;
}

export function pruneEmptyOverrides(overrides: StoredSettingsOverrides): StoredSettingsOverrides {
  const next = copyOverrides(overrides, false);
  if (overrides.quotaBridge?.token !== undefined) (next.quotaBridge ??= {}).token = overrides.quotaBridge.token;
  return next as StoredSettingsOverrides;
}

export function areStoredOverridesEqual(a: StoredSettingsOverrides, b: StoredSettingsOverrides): boolean {
  return JSON.stringify(pruneEmptyOverrides(a)) === JSON.stringify(pruneEmptyOverrides(b));
}

export function toPublicOverrides(overrides: StoredSettingsOverrides): AgySettingsOverrides {
  const out = copyOverrides(overrides, false);
  if (isValidQuotaBridgeToken(overrides.quotaBridge?.token)) (out.quotaBridge ??= {}).hasTokenOverride = true;
  return out as AgySettingsOverrides;
}

export function mergeEffectiveSettings(
  overrides: StoredSettingsOverrides,
  externalEnvPort?: number,
): AgyEffectiveSettings {
  const merged: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    const overrideVal = readSpec(overrides as Record<string, any>, spec);
    const val =
      overrideVal !== undefined
        ? overrideVal
        : readSpec(DEFAULT_EFFECTIVE_SETTINGS as unknown as Record<string, any>, spec);
    writeSpec(merged, spec, cloneSpec(spec, val));
  }
  merged.quotaBridge = {
    ...(isPlainRecord(merged.quotaBridge) ? merged.quotaBridge : {}),
    port: resolveQuotaBridgePortState(overrides, externalEnvPort).effectivePort,
  };
  return merged as AgyEffectiveSettings;
}

function cloneSection(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = Array.isArray(entry) ? [...entry] : entry;
  }
  return out;
}

export const hasLegacyPluginOptions = (rawOpts: unknown): boolean =>
  isPlainRecord(rawOpts) && Object.keys(rawOpts).length > 0;

/**
 * Converts `opencode.json(c)` plugin options into stored overrides, keeping only values that
 * differ from built-in defaults and recording warnings for invalid quota bridge settings.
 */
export function importLegacyPluginOptions(rawOpts: unknown): {
  readonly imported: StoredSettingsOverrides;
  readonly warnings: string[];
} {
  const warnings: string[] = [];
  const imported: StoredSettingsOverrides = {};
  if (!isPlainRecord(rawOpts)) return { imported, warnings };

  const importDisabledGroup = (
    raw: unknown,
    allOff: Record<string, unknown>,
    fields: ReadonlyArray<readonly [string, (v: unknown) => unknown]>,
  ) => {
    if (raw === false) return allOff;
    if (!isPlainRecord(raw)) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, pick] of fields) {
      const val = pick(raw[key]);
      if (val !== undefined) out[key] = val;
    }
    const merged = raw.enabled === false ? { ...allOff, ...out } : out;
    return Object.keys(merged).length > 0 ? merged : undefined;
  };
  const falseOnly = (v: unknown) => (v === false ? false : undefined);
  const nonEmptyList = (v: unknown) => {
    const list = normalizeStringList(v);
    return list.length > 0 ? list : undefined;
  };

  const tui = importDisabledGroup(
    rawOpts.tui,
    { quotaIndicator: false, sidebar: false, commands: false },
    [
      ["quotaIndicator", (v) => (typeof v === "boolean" ? v : undefined)],
      ["sidebar", falseOnly],
      ["commands", falseOnly],
    ],
  );
  if (tui) imported.tui = tui as StoredSettingsOverrides["tui"];

  const gui = importDisabledGroup(rawOpts.gui, { quotaPill: false, commands: false }, [
    ["quotaPill", falseOnly],
    ["commands", falseOnly],
  ]);
  if (gui) imported.gui = gui as StoredSettingsOverrides["gui"];

  if (isPlainRecord(rawOpts.updates) && rawOpts.updates.autoCheck === false) imported.updates = { autoCheck: false };

  const codeMode = importDisabledGroup(rawOpts.codeMode, { enabled: false }, [
    ["enabled", falseOnly],
    ["mcpAllow", nonEmptyList],
    ["mcpDeny", nonEmptyList],
  ]);
  if (codeMode) imported.codeMode = codeMode as StoredSettingsOverrides["codeMode"];

  if (rawOpts.skills === false) imported.skills = false;
  if (rawOpts.worktrees === false) imported.worktrees = false;

  if (isPlainRecord(rawOpts.quotaBridge)) {
    const qb: NonNullable<StoredSettingsOverrides["quotaBridge"]> = {};
    if (rawOpts.quotaBridge.enabled === false) qb.enabled = false;
    const rawPort = rawOpts.quotaBridge.port;
    if (rawPort !== undefined) {
      const validPort = normalizeStoredPort(rawPort);
      if (validPort !== undefined) qb.port = validPort;
      else if (rawPort !== 0) warnings.push("Invalid quotaBridge.port in opencode.json(c); it was not imported.");
    }
    const rawToken = rawOpts.quotaBridge.token;
    if (rawToken !== undefined) {
      if (isValidQuotaBridgeToken(rawToken)) qb.token = rawToken;
      else warnings.push("Invalid quotaBridge.token in opencode.json(c); it was not imported.");
    }
    if (Object.keys(qb).length > 0) imported.quotaBridge = qb;
  }

  const authMethod = normalizeAuthMethodValue(rawOpts.authMethod);
  if (authMethod) imported.authMethod = authMethod;

  if (isPlainRecord(rawOpts.mcpForward)) {
    const mf = importDisabledGroup(rawOpts.mcpForward, { enabled: false }, [
      ["enabled", falseOnly],
      ["allow", nonEmptyList],
      ["deny", nonEmptyList],
    ]);
    if (mf) imported.mcpForward = mf as StoredSettingsOverrides["mcpForward"];
  }

  return { imported: pruneEmptyOverrides(imported), warnings };
}

/** Merges imported `opencode.json(c)` options underneath existing stored overrides so stored values win. */
export function mergeImportedOverrides(
  existing: StoredSettingsOverrides,
  imported: StoredSettingsOverrides,
): StoredSettingsOverrides {
  const out: Record<string, any> = {};
  for (const section of new Set([...Object.keys(imported), ...Object.keys(existing)])) {
    const imp = (imported as Record<string, any>)[section];
    const cur = (existing as Record<string, any>)[section];
    if (isPlainRecord(imp) || isPlainRecord(cur)) {
      const merged = {
        ...(isPlainRecord(imp) ? (cloneSection(imp) as Record<string, unknown>) : {}),
        ...(isPlainRecord(cur) ? (cloneSection(cur) as Record<string, unknown>) : {}),
      };
      if (Object.keys(merged).length > 0) out[section] = merged;
    } else if (cur !== undefined || imp !== undefined) {
      out[section] = cloneSection(cur !== undefined ? cur : imp);
    }
  }
  return pruneEmptyOverrides(out as StoredSettingsOverrides);
}

export function diffEffectiveSettings(
  prev: AgyEffectiveSettings,
  next: AgyEffectiveSettings,
  prevToken: string | undefined,
  nextToken: string | undefined,
): string[] {
  const changed: string[] = [];
  for (const spec of SETTING_FIELDS) {
    const a = readSpec(prev as unknown as Record<string, any>, spec);
    const b = readSpec(next as unknown as Record<string, any>, spec);
    const same =
      spec.kind === "stringList"
        ? Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])
        : a === b;
    if (!same) changed.push(spec.key);
    if (spec.key === "quotaBridge.enabled" && prevToken !== nextToken) changed.push("quotaBridge.token");
  }
  return changed;
}

export function resolveQuotaBridgeTokenState(
  overrides: StoredSettingsOverrides,
  externalEnvToken: string | undefined,
): { readonly info: AgyQuotaBridgeTokenInfo; readonly effectiveToken?: string } {
  if (externalEnvToken) {
    return {
      info: { configured: true, source: "env", readOnly: true, masked: maskSecretToken(externalEnvToken) },
      effectiveToken: externalEnvToken,
    };
  }
  const storedToken = overrides.quotaBridge?.token;
  if (isValidQuotaBridgeToken(storedToken)) {
    return {
      info: { configured: true, source: "storage", readOnly: false, masked: maskSecretToken(storedToken) },
      effectiveToken: storedToken,
    };
  }
  return { info: { configured: false, source: "none", readOnly: false }, effectiveToken: undefined };
}

export function resolveQuotaBridgePortState(
  overrides: StoredSettingsOverrides,
  externalEnvPort: number | undefined,
): { readonly info: AgyQuotaBridgePortInfo; readonly effectivePort: number } {
  if (externalEnvPort !== undefined) {
    return { info: { port: externalEnvPort, source: "env", readOnly: true }, effectivePort: externalEnvPort };
  }
  const storedPort = normalizeStoredPort(overrides.quotaBridge?.port);
  return storedPort !== undefined
    ? { info: { port: storedPort, source: "storage", readOnly: false }, effectivePort: storedPort }
    : { info: { port: 0, source: "default", readOnly: false }, effectivePort: 0 };
}

export function applyPatchToOverrides(
  current: StoredSettingsOverrides,
  patch: AgyUpdateSettingsInput,
  getExternalEnvQuotaToken: () => string | undefined,
  getExternalEnvQuotaPort?: () => number | undefined,
): OverridesMutationResult {
  if (!isPlainRecord(patch)) return err("invalid_input", "Settings update request must be an object.");
  const next: Record<string, any> = pruneEmptyOverrides(current);

  for (const section of VALID_SECTIONS) {
    const sectionPatch = (patch as Record<string, unknown>)[section];
    if (sectionPatch === undefined) continue;
    const specs = FIELDS_BY_SECTION.get(section) ?? [];

    if (!NESTED_SECTIONS.has(section)) {
      const spec = specs[0];
      if (!spec) continue;
      const validated = validatePatchSpec(spec, sectionPatch);
      if (validated.ok === false) return validated;
      writeSpec(next, spec, validated.value);
      continue;
    }

    if (!isPlainRecord(sectionPatch)) return err("invalid_input", `${section} settings must be an object.`);

    if (section === "quotaBridge" && sectionPatch.port !== undefined) {
      if (getExternalEnvQuotaPort?.() !== undefined) {
        return err("port_env_locked", `Quota bridge port is read-only while ${QUOTA_BRIDGE_PORT_ENV} is set in the environment.`);
      }
      const port = sectionPatch.port;
      if (port === null || port === 0) {
        if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge.port;
      } else {
        const validPort = normalizeStoredPort(port);
        if (validPort === undefined) {
          return err("invalid_port", "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).");
        }
        (next.quotaBridge ??= {}).port = validPort;
      }
    }

    for (const spec of specs) {
      if (!spec.field || (section === "quotaBridge" && spec.field === "port")) continue;
      const rawField = sectionPatch[spec.field];
      if (rawField === undefined) continue;
      const validated = validatePatchSpec(spec, rawField);
      if (validated.ok === false) return validated;
      writeSpec(next, spec, validated.value);
    }

    if (section === "quotaBridge" && sectionPatch.token !== undefined) {
      if (getExternalEnvQuotaToken()) {
        return err("token_env_locked", `Quota bridge token is read-only while ${QUOTA_BRIDGE_TOKEN_ENV} is set in the environment.`);
      }
      const token = sectionPatch.token;
      if (token === null || token === "") {
        if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge.token;
      } else if (typeof token === "string") {
        if (!isValidQuotaBridgeToken(token)) {
          return err(
            "invalid_token",
            `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters with no surrounding whitespace (or empty to clear).`,
          );
        }
        (next.quotaBridge ??= {}).token = token;
      } else {
        return err("invalid_token", `Quota bridge token must be a string (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters) or null.`);
      }
    }
  }

  return { ok: true, next: pruneEmptyOverrides(next as StoredSettingsOverrides) };
}

export function applyResetToOverrides(
  current: StoredSettingsOverrides,
  input: AgyResetSettingsInput | undefined,
): OverridesMutationResult {
  if (input !== undefined && !isPlainRecord(input)) return err("invalid_input", "Settings reset request must be an object.");
  const sections = Array.isArray(input?.sections) ? input.sections : [];
  const keys = Array.isArray(input?.keys) ? input.keys : [];
  if (sections.length === 0 && keys.length === 0) return { ok: true, next: {} };

  const next: Record<string, any> = pruneEmptyOverrides(current);
  for (const rawSection of sections) {
    if (typeof rawSection !== "string" || !VALID_SECTIONS.has(rawSection as AgySettingsSection)) {
      return err("invalid_input", `Unknown settings section "${String(rawSection)}".`);
    }
    delete next[rawSection];
  }
  for (const rawKey of keys) {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key) continue;
    if (VALID_SECTIONS.has(key as AgySettingsSection)) {
      delete next[key];
      continue;
    }
    if (key === "quotaBridge.token") {
      if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge.token;
      continue;
    }
    const spec = FIELD_BY_KEY.get(key);
    if (!spec?.field) return err("invalid_input", `Unknown settings key "${key}".`);
    if (isPlainRecord(next[spec.section])) delete next[spec.section][spec.field];
  }

  return { ok: true, next: pruneEmptyOverrides(next as StoredSettingsOverrides) };
}

function normalizeMcpServerStatus(raw: unknown, configDisabled?: boolean): AgyAvailableMcpServerStatus {
  const statusVal = isPlainRecord(raw) ? raw.status : raw;
  if (
    statusVal === "connected" ||
    statusVal === "pending" ||
    statusVal === "disabled" ||
    statusVal === "failed" ||
    statusVal === "needs_auth"
  ) {
    return statusVal;
  }
  return configDisabled === true ? "disabled" : "unknown";
}

export function buildAvailableMcpServers(
  configEntries: ReadonlyArray<readonly [string, any]>,
  liveListRaw: unknown,
): AgyAvailableMcpServer[] {
  const liveList = Array.isArray(liveListRaw)
    ? liveListRaw
    : isPlainRecord(liveListRaw) && Array.isArray(liveListRaw.data)
      ? liveListRaw.data
      : [];

  const statusByName = new Map<string, AgyAvailableMcpServerStatus>();
  for (const item of liveList) {
    const name = isPlainRecord(item) && typeof item.name === "string" ? item.name.trim() : "";
    if (name && !INTERNAL_MCP_SERVER_NAMES.has(name.toLowerCase())) {
      statusByName.set(name, normalizeMcpServerStatus(item.status));
    }
  }

  const configByName = new Map<string, any>();
  for (const [rawName, cfg] of configEntries) {
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (name && !INTERNAL_MCP_SERVER_NAMES.has(name.toLowerCase())) configByName.set(name, cfg);
  }

  return [...new Set([...configByName.keys(), ...statusByName.keys()])]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const cfg = configByName.get(name);
      const type: AgyAvailableMcpServerType =
        cfg?.type === "local" ? "local" : cfg?.type === "remote" ? "remote" : "unknown";
      const disabled = cfg?.disabled === true ? true : undefined;
      const codemode = typeof cfg?.codemode === "boolean" ? cfg.codemode : undefined;
      return {
        name,
        type,
        status: statusByName.get(name) ?? normalizeMcpServerStatus(undefined, disabled),
        ...(disabled !== undefined ? { disabled } : {}),
        ...(codemode !== undefined ? { codemode } : {}),
        codeModeEligible: cfg
          ? resolveCodeModeMcpTargets([[name, cfg]], { enabled: true, mcpAllow: [name], mcpDeny: [] }).length > 0
          : false,
        forwardEligible: cfg
          ? buildForwardedMcpServers([[name, cfg]], { enabled: true, allow: [name], deny: [] }).names.length > 0
          : false,
      };
    });
}

export const toBridgeCodeModeOptions = (settings: AgyEffectiveSettings): CodeModeOptions => ({
  enabled: settings.codeMode.enabled,
  mcpAllow: [...settings.codeMode.mcpAllow],
  mcpDeny: [...settings.codeMode.mcpDeny],
});

export const toBridgeMcpForwardOptions = (settings: AgyEffectiveSettings): McpForwardOptions => ({
  enabled: settings.mcpForward.enabled,
  allow: [...settings.mcpForward.allow],
  deny: [...settings.mcpForward.deny],
});

export function createSettingsMutationQueue(): {
  readonly enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly drain: () => Promise<void>;
} {
  let queue: Promise<void> = Promise.resolve();
  return {
    enqueue: <T>(fn: () => Promise<T>): Promise<T> => {
      const next = queue.then(fn, fn);
      queue = next.then(() => undefined, () => undefined);
      return next;
    },
    drain: () => queue.catch(() => {}),
  };
}

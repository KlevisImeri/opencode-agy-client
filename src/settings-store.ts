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
import { QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "./tui-helpers.js";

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
  readonly arrayErrorLabel?: string;
}

const SETTING_FIELDS: readonly SettingFieldSpec[] = [
  { key: "tui.quotaIndicator", section: "tui", field: "quotaIndicator", kind: "quotaIndicator" },
  { key: "tui.sidebar", section: "tui", field: "sidebar", kind: "boolean" },
  { key: "tui.commands", section: "tui", field: "commands", kind: "boolean" },
  { key: "gui.quotaPill", section: "gui", field: "quotaPill", kind: "boolean" },
  { key: "gui.commands", section: "gui", field: "commands", kind: "boolean" },
  { key: "updates.autoCheck", section: "updates", field: "autoCheck", kind: "boolean" },
  { key: "codeMode.enabled", section: "codeMode", field: "enabled", kind: "boolean", requiresRefresh: true },
  {
    key: "codeMode.mcpAllow",
    section: "codeMode",
    field: "mcpAllow",
    kind: "stringList",
    requiresRefresh: true,
    arrayErrorLabel: "an array of server names",
  },
  {
    key: "codeMode.mcpDeny",
    section: "codeMode",
    field: "mcpDeny",
    kind: "stringList",
    requiresRefresh: true,
    arrayErrorLabel: "an array of server names",
  },
  { key: "skills", section: "skills", kind: "boolean", requiresRefresh: true },
  { key: "worktrees", section: "worktrees", kind: "boolean", requiresRefresh: true },
  { key: "quotaBridge.enabled", section: "quotaBridge", field: "enabled", kind: "boolean" },
  { key: "quotaBridge.port", section: "quotaBridge", field: "port", kind: "port" },
  { key: "authMethod", section: "authMethod", kind: "authMethod", requiresRefresh: true },
  { key: "mcpForward.enabled", section: "mcpForward", field: "enabled", kind: "boolean", requiresRefresh: true },
  {
    key: "mcpForward.allow",
    section: "mcpForward",
    field: "allow",
    kind: "stringList",
    requiresRefresh: true,
    arrayErrorLabel: "an array of server names",
  },
  {
    key: "mcpForward.deny",
    section: "mcpForward",
    field: "deny",
    kind: "stringList",
    requiresRefresh: true,
    arrayErrorLabel: "an array of server names",
  },
];

const VALID_SETTINGS_SECTIONS = new Set<AgySettingsSection>(SETTING_FIELDS.map((spec) => spec.section));
const NESTED_SECTIONS = new Set<AgySettingsSection>(
  SETTING_FIELDS.filter((spec) => spec.field !== undefined).map((spec) => spec.section),
);
const FIELD_BY_KEY = new Map<string, SettingFieldSpec>(SETTING_FIELDS.map((spec) => [spec.key, spec]));
const FIELDS_BY_SECTION = new Map<AgySettingsSection, SettingFieldSpec[]>();
for (const spec of SETTING_FIELDS) {
  const list = FIELDS_BY_SECTION.get(spec.section) ?? [];
  list.push(spec);
  FIELDS_BY_SECTION.set(spec.section, list);
}

export const REFRESH_REQUIRED_SETTING_KEYS = new Set(
  SETTING_FIELDS.filter((spec) => spec.requiresRefresh).map((spec) => spec.key),
);

export interface StoredSettingsOverrides {
  tui?: {
    quotaIndicator?: AgyQuotaIndicatorSetting;
    sidebar?: boolean;
    commands?: boolean;
  };
  gui?: {
    quotaPill?: boolean;
    commands?: boolean;
  };
  updates?: {
    autoCheck?: boolean;
  };
  codeMode?: {
    enabled?: boolean;
    mcpAllow?: string[];
    mcpDeny?: string[];
  };
  skills?: boolean;
  worktrees?: boolean;
  quotaBridge?: {
    enabled?: boolean;
    port?: number;
    token?: string;
  };
  authMethod?: AgyAuthMethodSetting;
  mcpForward?: {
    enabled?: boolean;
    allow?: string[];
    deny?: string[];
  };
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      seen.add(item.trim());
    }
  }
  return [...seen];
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function normalizeAuthMethodValue(raw: unknown): AgyAuthMethodSetting | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  return isKnownAcpAuthMethod(trimmed) ? (trimmed as AgyAuthMethodSetting) : undefined;
}

function isQuotaIndicatorValue(raw: unknown): raw is AgyQuotaIndicatorSetting {
  return raw === "auto" || typeof raw === "boolean";
}

function maskSecretToken(token: string): string {
  if (token.length >= 16) {
    return `••••••••${token.slice(-4)}`;
  }
  return "••••••••";
}

function readSpecValue(container: Record<string, any>, spec: SettingFieldSpec): unknown {
  if (!spec.field) return container[spec.section];
  const group = container[spec.section];
  return isPlainRecord(group) ? group[spec.field] : undefined;
}

function writeSpecValue(container: Record<string, any>, spec: SettingFieldSpec, value: unknown): void {
  if (!spec.field) {
    container[spec.section] = value;
    return;
  }
  if (!isPlainRecord(container[spec.section])) {
    container[spec.section] = {};
  }
  (container[spec.section] as Record<string, unknown>)[spec.field] = value;
}

function cloneSpecValue(spec: SettingFieldSpec, value: unknown): unknown {
  return spec.kind === "stringList" && Array.isArray(value) ? [...value] : value;
}

function sanitizeSpecValue(spec: SettingFieldSpec, raw: unknown): unknown {
  switch (spec.kind) {
    case "boolean":
      return typeof raw === "boolean" ? raw : undefined;
    case "quotaIndicator":
      return isQuotaIndicatorValue(raw) ? raw : undefined;
    case "stringList":
      return Array.isArray(raw) ? normalizeStringList(raw) : undefined;
    case "authMethod":
      return normalizeAuthMethodValue(raw);
    case "port":
      return normalizeStoredPort(raw);
  }
}

function normalizeStoredPort(raw: unknown): number | undefined {
  return isValidQuotaBridgePort(raw) && raw >= 1 ? raw : undefined;
}

function validateSpecPatchValue(spec: SettingFieldSpec, raw: unknown): ValidationResult<unknown> {
  switch (spec.kind) {
    case "boolean":
      return typeof raw === "boolean"
        ? { ok: true, value: raw }
        : { ok: false, code: "invalid_input", message: `${spec.key} must be a boolean.` };
    case "quotaIndicator":
      return isQuotaIndicatorValue(raw)
        ? { ok: true, value: raw }
        : { ok: false, code: "invalid_input", message: `${spec.key} must be "auto", true, or false.` };
    case "stringList":
      return Array.isArray(raw)
        ? { ok: true, value: normalizeStringList(raw) }
        : {
            ok: false,
            code: "invalid_input",
            message: `${spec.key} must be ${spec.arrayErrorLabel ?? "an array of strings"}.`,
          };
    case "authMethod": {
      const normalized = normalizeAuthMethodValue(raw);
      return normalized !== undefined
        ? { ok: true, value: normalized }
        : {
            ok: false,
            code: "invalid_auth_method",
            message:
              'authMethod must be "", "oauth-personal", "oauth-business", "gemini-api-key", or "agent-platform".',
          };
    }
    case "port": {
      const normalizedPort = normalizeStoredPort(raw);
      return normalizedPort !== undefined
        ? { ok: true, value: normalizedPort }
        : {
            ok: false,
            code: "invalid_port",
            message: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).",
          };
    }
  }
}

function equalSpecValue(spec: SettingFieldSpec, a: unknown, b: unknown): boolean {
  if (spec.kind === "stringList") {
    return sameStringList((a as readonly string[]) ?? [], (b as readonly string[]) ?? []);
  }
  return a === b;
}

export function sanitizeStoredOverrides(raw: unknown): StoredSettingsOverrides {
  if (!isPlainRecord(raw)) return {};
  const out: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    const candidate = readSpecValue(raw, spec);
    const sanitized = sanitizeSpecValue(spec, candidate);
    if (sanitized !== undefined) writeSpecValue(out, spec, sanitized);
  }
  if (isPlainRecord(raw.quotaBridge) && isValidQuotaBridgeToken(raw.quotaBridge.token)) {
    if (!isPlainRecord(out.quotaBridge)) out.quotaBridge = {};
    out.quotaBridge.token = raw.quotaBridge.token;
  }
  return out as StoredSettingsOverrides;
}

export function pruneEmptyOverrides(overrides: StoredSettingsOverrides): StoredSettingsOverrides {
  const next: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    const val = readSpecValue(overrides as Record<string, any>, spec);
    if (val !== undefined) writeSpecValue(next, spec, cloneSpecValue(spec, val));
  }
  if (overrides.quotaBridge?.token !== undefined) {
    if (!isPlainRecord(next.quotaBridge)) next.quotaBridge = {};
    next.quotaBridge.token = overrides.quotaBridge.token;
  }
  return next as StoredSettingsOverrides;
}

/**
 * Compares two stored override trees after pruning, so a semantic no-op patch
 * (same effective value, unchanged overrides) does not trigger a settings event.
 */
export function areStoredOverridesEqual(a: StoredSettingsOverrides, b: StoredSettingsOverrides): boolean {
  return JSON.stringify(pruneEmptyOverrides(a)) === JSON.stringify(pruneEmptyOverrides(b));
}

export function toPublicOverrides(overrides: StoredSettingsOverrides): AgySettingsOverrides {
  const out: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    const val = readSpecValue(overrides as Record<string, any>, spec);
    if (val !== undefined) writeSpecValue(out, spec, cloneSpecValue(spec, val));
  }
  const token = overrides.quotaBridge?.token;
  if (isValidQuotaBridgeToken(token)) {
    if (!isPlainRecord(out.quotaBridge)) out.quotaBridge = {};
    out.quotaBridge.hasTokenOverride = true;
  }
  return out as AgySettingsOverrides;
}

export function mergeEffectiveSettings(
  overrides: StoredSettingsOverrides,
  externalEnvPort?: number,
): AgyEffectiveSettings {
  const merged: Record<string, any> = {};
  for (const spec of SETTING_FIELDS) {
    const overrideVal = readSpecValue(overrides as Record<string, any>, spec);
    const effectiveVal =
      overrideVal !== undefined
        ? overrideVal
        : readSpecValue(DEFAULT_EFFECTIVE_SETTINGS as unknown as Record<string, any>, spec);
    writeSpecValue(merged, spec, cloneSpecValue(spec, effectiveVal));
  }
  const quotaBridge = isPlainRecord(merged.quotaBridge) ? merged.quotaBridge : {};
  merged.quotaBridge = {
    ...quotaBridge,
    port: resolveQuotaBridgePortState(overrides, externalEnvPort).effectivePort,
  };
  return merged as AgyEffectiveSettings;
}

function cloneOverrideSection(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    out[key] = Array.isArray(entry) ? [...entry] : entry;
  }
  return out;
}

/** Returns `true` when `ctx.options` still carries any `opencode.json(c)` plugin options. */
export function hasLegacyPluginOptions(rawOpts: unknown): boolean {
  return isPlainRecord(rawOpts) && Object.keys(rawOpts).length > 0;
}

/**
 * Converts `opencode.json(c)` plugin options into stored overrides, keeping only values that
 * differ from the built-in defaults. Invalid quota bridge values produce warnings instead of
 * disabling the bridge.
 */
export function importLegacyPluginOptions(rawOpts: unknown): {
  readonly imported: StoredSettingsOverrides;
  readonly warnings: string[];
} {
  const warnings: string[] = [];
  const imported: StoredSettingsOverrides = {};
  if (!isPlainRecord(rawOpts)) return { imported, warnings };

  const rawTui = rawOpts.tui;
  if (rawTui === false || (isPlainRecord(rawTui) && rawTui.enabled === false)) {
    imported.tui = { quotaIndicator: false, sidebar: false, commands: false };
  } else if (isPlainRecord(rawTui)) {
    const tui: { quotaIndicator?: AgyQuotaIndicatorSetting; sidebar?: boolean; commands?: boolean } = {};
    if (rawTui.quotaIndicator === true || rawTui.quotaIndicator === false) tui.quotaIndicator = rawTui.quotaIndicator;
    if (rawTui.sidebar === false) tui.sidebar = false;
    if (rawTui.commands === false) tui.commands = false;
    if (Object.keys(tui).length > 0) imported.tui = tui;
  }

  const rawGui = rawOpts.gui;
  if (rawGui === false || (isPlainRecord(rawGui) && rawGui.enabled === false)) {
    imported.gui = { quotaPill: false, commands: false };
  } else if (isPlainRecord(rawGui)) {
    const gui: { quotaPill?: boolean; commands?: boolean } = {};
    if (rawGui.quotaPill === false) gui.quotaPill = false;
    if (rawGui.commands === false) gui.commands = false;
    if (Object.keys(gui).length > 0) imported.gui = gui;
  }

  const rawUpdates = isPlainRecord(rawOpts.updates) ? rawOpts.updates : undefined;
  if (rawUpdates?.autoCheck === false) imported.updates = { autoCheck: false };

  const rawCodeMode = rawOpts.codeMode;
  if (rawCodeMode === false) {
    imported.codeMode = { enabled: false };
  } else if (isPlainRecord(rawCodeMode)) {
    const codeMode: { enabled?: boolean; mcpAllow?: string[]; mcpDeny?: string[] } = {};
    if (rawCodeMode.enabled === false) codeMode.enabled = false;
    const allow = normalizeStringList(rawCodeMode.mcpAllow);
    if (allow.length > 0) codeMode.mcpAllow = allow;
    const deny = normalizeStringList(rawCodeMode.mcpDeny);
    if (deny.length > 0) codeMode.mcpDeny = deny;
    if (Object.keys(codeMode).length > 0) imported.codeMode = codeMode;
  }

  if (rawOpts.skills === false) imported.skills = false;
  if (rawOpts.worktrees === false) imported.worktrees = false;

  const rawQuotaBridge = isPlainRecord(rawOpts.quotaBridge) ? rawOpts.quotaBridge : undefined;
  if (rawQuotaBridge) {
    const quotaBridge: { enabled?: boolean; port?: number; token?: string } = {};
    if (rawQuotaBridge.enabled === false) quotaBridge.enabled = false;
    const rawPort = rawQuotaBridge.port;
    if (rawPort !== undefined) {
      if (isValidQuotaBridgePort(rawPort) && rawPort >= 1) quotaBridge.port = rawPort;
      else if (rawPort !== 0) {
        warnings.push("Invalid quotaBridge.port in opencode.json(c); it was not imported.");
      }
    }
    const rawToken = rawQuotaBridge.token;
    if (rawToken !== undefined) {
      if (isValidQuotaBridgeToken(rawToken)) quotaBridge.token = rawToken;
      else warnings.push("Invalid quotaBridge.token in opencode.json(c); it was not imported.");
    }
    if (Object.keys(quotaBridge).length > 0) imported.quotaBridge = quotaBridge;
  }

  const authMethod = normalizeAuthMethodValue(rawOpts.authMethod);
  if (authMethod) imported.authMethod = authMethod;

  const rawMcpForward = isPlainRecord(rawOpts.mcpForward) ? rawOpts.mcpForward : undefined;
  if (rawMcpForward) {
    const mcpForward: { enabled?: boolean; allow?: string[]; deny?: string[] } = {};
    if (rawMcpForward.enabled === false) mcpForward.enabled = false;
    const allow = normalizeStringList(rawMcpForward.allow);
    if (allow.length > 0) mcpForward.allow = allow;
    const deny = normalizeStringList(rawMcpForward.deny);
    if (deny.length > 0) mcpForward.deny = deny;
    if (Object.keys(mcpForward).length > 0) imported.mcpForward = mcpForward;
  }

  return { imported: pruneEmptyOverrides(imported), warnings };
}

/** Merges imported `opencode.json(c)` options underneath existing stored overrides so stored values win. */
export function mergeImportedOverrides(
  existing: StoredSettingsOverrides,
  imported: StoredSettingsOverrides,
): StoredSettingsOverrides {
  const out: Record<string, any> = {};
  const sections = new Set([...Object.keys(imported), ...Object.keys(existing)]);
  for (const section of sections) {
    const importedValue = (imported as Record<string, any>)[section];
    const existingValue = (existing as Record<string, any>)[section];
    if (isPlainRecord(importedValue) || isPlainRecord(existingValue)) {
      const merged = {
        ...(isPlainRecord(importedValue) ? (cloneOverrideSection(importedValue) as Record<string, unknown>) : {}),
        ...(isPlainRecord(existingValue) ? (cloneOverrideSection(existingValue) as Record<string, unknown>) : {}),
      };
      if (Object.keys(merged).length > 0) out[section] = merged;
      continue;
    }
    const chosen = existingValue !== undefined ? existingValue : importedValue;
    if (chosen !== undefined) out[section] = cloneOverrideSection(chosen);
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
    const prevVal = readSpecValue(prev as unknown as Record<string, any>, spec);
    const nextVal = readSpecValue(next as unknown as Record<string, any>, spec);
    if (!equalSpecValue(spec, prevVal, nextVal)) changed.push(spec.key);
    if (spec.key === "quotaBridge.enabled" && prevToken !== nextToken) {
      changed.push("quotaBridge.token");
    }
  }
  return changed;
}

export function resolveQuotaBridgeTokenState(
  overrides: StoredSettingsOverrides,
  externalEnvToken: string | undefined,
): { readonly info: AgyQuotaBridgeTokenInfo; readonly effectiveToken?: string } {
  if (externalEnvToken) {
    return {
      info: {
        configured: true,
        source: "env",
        readOnly: true,
        masked: maskSecretToken(externalEnvToken),
      },
      effectiveToken: externalEnvToken,
    };
  }
  const storedToken = overrides.quotaBridge?.token;
  if (isValidQuotaBridgeToken(storedToken)) {
    return {
      info: {
        configured: true,
        source: "storage",
        readOnly: false,
        masked: maskSecretToken(storedToken),
      },
      effectiveToken: storedToken,
    };
  }
  return {
    info: {
      configured: false,
      source: "none",
      readOnly: false,
    },
    effectiveToken: undefined,
  };
}

/** Resolves the effective quota bridge port with precedence `env > storage > default (0, automatic)`. */
export function resolveQuotaBridgePortState(
  overrides: StoredSettingsOverrides,
  externalEnvPort: number | undefined,
): { readonly info: AgyQuotaBridgePortInfo; readonly effectivePort: number } {
  if (externalEnvPort !== undefined) {
    return {
      info: { port: externalEnvPort, source: "env", readOnly: true },
      effectivePort: externalEnvPort,
    };
  }
  const storedPort = overrides.quotaBridge?.port;
  if (isValidQuotaBridgePort(storedPort) && storedPort >= 1) {
    return {
      info: { port: storedPort, source: "storage", readOnly: false },
      effectivePort: storedPort,
    };
  }
  return {
    info: { port: 0, source: "default", readOnly: false },
    effectivePort: 0,
  };
}

export function applyPatchToOverrides(
  current: StoredSettingsOverrides,
  patch: AgyUpdateSettingsInput,
  getExternalEnvQuotaToken: () => string | undefined,
  getExternalEnvQuotaPort?: () => number | undefined,
): OverridesMutationResult {
  if (!isPlainRecord(patch)) {
    return { ok: false, code: "invalid_input", message: "Settings update request must be an object." };
  }
  const next: Record<string, any> = pruneEmptyOverrides(current);

  for (const section of VALID_SETTINGS_SECTIONS) {
    const sectionPatch = (patch as Record<string, unknown>)[section];
    if (sectionPatch === undefined) continue;

    const specs = FIELDS_BY_SECTION.get(section) ?? [];
    if (!NESTED_SECTIONS.has(section)) {
      const spec = specs[0];
      if (!spec) continue;
      const validated = validateSpecPatchValue(spec, sectionPatch);
      if (validated.ok === false) return validated;
      writeSpecValue(next, spec, validated.value);
      continue;
    }

    if (!isPlainRecord(sectionPatch)) {
      return { ok: false, code: "invalid_input", message: `${section} settings must be an object.` };
    }

    if (section === "quotaBridge" && sectionPatch.port !== undefined) {
      if (getExternalEnvQuotaPort?.() !== undefined) {
        return {
          ok: false,
          code: "port_env_locked",
          message: `Quota bridge port is read-only while ${QUOTA_BRIDGE_PORT_ENV} is set in the environment.`,
        };
      }
      const port = sectionPatch.port;
      if (port === null || port === 0) {
        if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge.port;
      } else if (isValidQuotaBridgePort(port)) {
        if (!isPlainRecord(next.quotaBridge)) next.quotaBridge = {};
        next.quotaBridge.port = port;
      } else {
        return {
          ok: false,
          code: "invalid_port",
          message: "Quota bridge port must be an integer from 1 to 65535 (or 0/empty for Auto).",
        };
      }
    }

    for (const spec of specs) {
      if (!spec.field) continue;
      if (section === "quotaBridge" && spec.field === "port") continue;
      const fieldRaw = sectionPatch[spec.field];
      if (fieldRaw === undefined) continue;
      const validated = validateSpecPatchValue(spec, fieldRaw);
      if (validated.ok === false) return validated;
      writeSpecValue(next, spec, validated.value);
    }

    if (section === "quotaBridge" && sectionPatch.token !== undefined) {
      if (getExternalEnvQuotaToken()) {
        return {
          ok: false,
          code: "token_env_locked",
          message: `Quota bridge token is read-only while ${QUOTA_BRIDGE_TOKEN_ENV} is set in the environment.`,
        };
      }
      if (sectionPatch.token === null || sectionPatch.token === "") {
        if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge.token;
      } else if (typeof sectionPatch.token === "string") {
        if (!isValidQuotaBridgeToken(sectionPatch.token)) {
          return {
            ok: false,
            code: "invalid_token",
            message: `Quota bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters with no surrounding whitespace (or empty to clear).`,
          };
        }
        if (!isPlainRecord(next.quotaBridge)) next.quotaBridge = {};
        next.quotaBridge.token = sectionPatch.token;
      } else {
        return {
          ok: false,
          code: "invalid_token",
          message: `Quota bridge token must be a string (at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters) or null.`,
        };
      }
    }
  }

  return { ok: true, next: pruneEmptyOverrides(next as StoredSettingsOverrides) };
}

export function applyResetToOverrides(
  current: StoredSettingsOverrides,
  input: AgyResetSettingsInput | undefined,
): OverridesMutationResult {
  if (input !== undefined && !isPlainRecord(input)) {
    return { ok: false, code: "invalid_input", message: "Settings reset request must be an object." };
  }
  const sections = Array.isArray(input?.sections) ? input.sections : [];
  const keys = Array.isArray(input?.keys) ? input.keys : [];
  if (sections.length === 0 && keys.length === 0) {
    return { ok: true, next: {} };
  }

  const next: Record<string, any> = pruneEmptyOverrides(current);

  for (const rawSection of sections) {
    if (typeof rawSection !== "string" || !VALID_SETTINGS_SECTIONS.has(rawSection as AgySettingsSection)) {
      return { ok: false, code: "invalid_input", message: `Unknown settings section "${String(rawSection)}".` };
    }
    delete next[rawSection];
  }

  for (const rawKey of keys) {
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key) continue;
    if (VALID_SETTINGS_SECTIONS.has(key as AgySettingsSection)) {
      delete next[key];
      continue;
    }
    if (key === "quotaBridge.token") {
      if (isPlainRecord(next.quotaBridge)) delete next.quotaBridge.token;
      continue;
    }
    const spec = FIELD_BY_KEY.get(key);
    if (!spec || !spec.field) {
      return { ok: false, code: "invalid_input", message: `Unknown settings key "${key}".` };
    }
    if (isPlainRecord(next[spec.section])) {
      delete next[spec.section][spec.field];
    }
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
    if (!isPlainRecord(item) || typeof item.name !== "string") continue;
    const name = item.name.trim();
    if (!name || INTERNAL_MCP_SERVER_NAMES.has(name.toLowerCase())) continue;
    statusByName.set(name, normalizeMcpServerStatus(item.status));
  }

  const configByName = new Map<string, any>();
  for (const [rawName, cfg] of configEntries) {
    if (typeof rawName !== "string") continue;
    const name = rawName.trim();
    if (!name || INTERNAL_MCP_SERVER_NAMES.has(name.toLowerCase())) continue;
    configByName.set(name, cfg);
  }

  const allNames = new Set<string>([...configByName.keys(), ...statusByName.keys()]);
  const servers: AgyAvailableMcpServer[] = [];
  for (const name of [...allNames].sort((a, b) => a.localeCompare(b))) {
    const cfg = configByName.get(name);
    const type: AgyAvailableMcpServerType =
      cfg?.type === "local" ? "local" : cfg?.type === "remote" ? "remote" : "unknown";
    const disabled = cfg?.disabled === true ? true : undefined;
    const codemode = typeof cfg?.codemode === "boolean" ? cfg.codemode : undefined;
    const status = statusByName.get(name) ?? normalizeMcpServerStatus(undefined, disabled);
    const codeModeEligible = cfg
      ? resolveCodeModeMcpTargets([[name, cfg]], { enabled: true, mcpAllow: [name], mcpDeny: [] }).length > 0
      : false;
    const forwardEligible = cfg
      ? buildForwardedMcpServers([[name, cfg]], { enabled: true, allow: [name], deny: [] }).names.length > 0
      : false;
    servers.push({
      name,
      type,
      status,
      ...(disabled !== undefined ? { disabled } : {}),
      ...(codemode !== undefined ? { codemode } : {}),
      codeModeEligible,
      forwardEligible,
    });
  }
  return servers;
}

export function toBridgeCodeModeOptions(settings: AgyEffectiveSettings): CodeModeOptions {
  return {
    enabled: settings.codeMode.enabled,
    mcpAllow: [...settings.codeMode.mcpAllow],
    mcpDeny: [...settings.codeMode.mcpDeny],
  };
}

export function toBridgeMcpForwardOptions(settings: AgyEffectiveSettings): McpForwardOptions {
  return {
    enabled: settings.mcpForward.enabled,
    allow: [...settings.mcpForward.allow],
    deny: [...settings.mcpForward.deny],
  };
}

export function createSettingsMutationQueue(): {
  readonly enqueue: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly drain: () => Promise<void>;
} {
  let queue: Promise<void> = Promise.resolve();
  return {
    enqueue: <T>(fn: () => Promise<T>): Promise<T> => {
      const next = queue.then(fn, fn);
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    drain: () => queue.catch(() => {}),
  };
}

import path from "node:path";
import { Plugin } from "@opencode/plugin";
import type { AcpDiscoveredModel } from "./acp-client.js";
import {
  buildForwardedMcpServers,
  normalizeCodeModeOptions,
  resolveCodeModeMcpTargets,
  type CodeModeOptions,
  type McpForwardOptions,
} from "./code-mode-config.js";
import { SubagentBroker } from "./subagent-broker.js";
import { fetchAgyQuotaStructured, formatAgyQuotaBuckets, isKnownAcpAuthMethod, scrubSecrets } from "./binary.js";
import {
  QUOTA_BRIDGE_TOKEN_ENV,
  startAgyQuotaBridge,
  toQuotaV1Payload,
  type AgyQuotaBridgeHandle,
} from "./quota-bridge.js";
import {
  ACP_PROVIDER_ID,
  defaultContextLimitForModel,
  PLUGIN_ID,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  summarizeTitleFromMessages,
} from "./prompt-guard.js";
import {
  AgySessionBridge,
  clearReloadHandoverForLocation,
  extractOpenCodeDate,
  extractOpenCodeInstructions,
  isTempDirectory,
} from "./session-bridge.js";
import { extractOpenCodeSkillEntries } from "./skill-bridge.js";
import {
  AgyRpc,
  type AgyAuthMethodSetting,
  type AgyAvailableMcpServer,
  type AgyAvailableMcpServerStatus,
  type AgyAvailableMcpServerType,
  type AgyBlockState,
  type AgyEffectiveSettings,
  type AgyQuotaBridgeTokenInfo,
  type AgyQuotaIndicatorSetting,
  type AgyResetSettingsInput,
  type AgySettingsErrorCode,
  type AgySettingsOverrides,
  type AgySettingsSection,
  type AgySettingsSnapshot,
  type AgyUpdateSettingsInput,
} from "./rpc.js";
import { resolveGuiOptions } from "./gui-helpers.js";
import { resolveTuiOptions } from "./tui-helpers.js";

const ACP_WORKFLOW_COMMANDS = [
  { name: "agy-goal", acpCommand: "goal", description: "Run until the specified goal is completely finished (Antigravity native /goal)." },
  { name: "plan", acpCommand: "plan", description: "Plan carefully before executing a task (Antigravity ACP)." },
  { name: "grill-me", acpCommand: "grill-me", description: "Interview me to align on a plan (Antigravity ACP)." },
  { name: "browser", acpCommand: "browser", description: "Invoke Antigravity's browser agent for web tasks (Antigravity ACP)." },
  { name: "schedule", acpCommand: "schedule", description: "Run an instruction on a recurring schedule or one-time timer (Antigravity ACP)." },
  { name: "teamwork", acpCommand: "teamwork", description: "Invoke a team of Antigravity agents for large projects (Antigravity ACP)." },
  { name: "learn", acpCommand: "learn", description: "Reflect on recent successes or corrections to capture reusable skills or rules (Antigravity ACP)." },
  { name: "boost", acpCommand: "boost", description: "Invoke the Boost multi-agent orchestrator for complex tasks (Antigravity ACP)." },
  { name: "swarm", acpCommand: "swarm", description: "Run a parallel Antigravity agent swarm (Preview & Quota Heavy, Antigravity ACP)." },
] as const;

interface CatalogModelReference {
  readonly cost?: unknown;
  readonly family?: string;
  readonly time?: { readonly released?: unknown };
}

function readCatalogEntry(models: unknown, key: string): CatalogModelReference | undefined {
  if (!models || typeof models !== "object") return undefined;
  const candidate =
    typeof (models as { get?: unknown }).get === "function"
      ? (models as { get(key: string): unknown }).get(key)
      : Object.hasOwn(models, key)
        ? (models as Record<string, unknown>)[key]
        : undefined;
  return candidate && typeof candidate === "object" ? (candidate as CatalogModelReference) : undefined;
}

function lookupCatalogModel(
  models: unknown,
  modelId: string,
  options?: { readonly allowVertexDefault?: boolean },
): CatalogModelReference | undefined {
  const exact = readCatalogEntry(models, modelId);
  if (exact) return exact;
  if (options?.allowVertexDefault && !modelId.includes("@")) {
    return readCatalogEntry(models, `${modelId}@default`);
  }
  return undefined;
}

function readCatalogReleasedTime(ref?: CatalogModelReference): number | undefined {
  const released = ref?.time?.released;
  return typeof released === "number" && Number.isFinite(released) && released > 0 ? released : undefined;
}

function inferModelFamily(model: AcpDiscoveredModel, referenceFamily?: string): string {
  if (typeof model.family === "string" && model.family.trim()) return model.family;
  if (typeof referenceFamily === "string" && referenceFamily.trim()) return referenceFamily;
  if (/flash/i.test(model.id)) return "gemini-flash";
  if (/haiku/i.test(model.id)) return "claude-haiku";
  return model.id;
}

function buildModelEntries(
  models: readonly AcpDiscoveredModel[],
  bridgeGeneration: string,
  options?: {
    readonly pricingProviderId?: "google" | "google-vertex";
    readonly pricingModels?: unknown;
    readonly referenceModels?: unknown;
  },
): any[] {
  const allowVertexDefault = options?.pricingProviderId === "google-vertex";
  return models.map((m) => {
    const context =
      typeof m.contextLimit === "number" && Number.isFinite(m.contextLimit) && m.contextLimit > 0
        ? Math.trunc(m.contextLimit)
        : defaultContextLimitForModel(m.id);
    const pricingRef = lookupCatalogModel(options?.pricingModels, m.id, { allowVertexDefault });
    const referenceRef =
      !allowVertexDefault && options?.referenceModels === options?.pricingModels
        ? pricingRef
        : lookupCatalogModel(options?.referenceModels, m.id);
    const referenceFamily =
      (typeof pricingRef?.family === "string" && pricingRef.family.trim() ? pricingRef.family : undefined) ??
      referenceRef?.family;
    const released = readCatalogReleasedTime(pricingRef) ?? readCatalogReleasedTime(referenceRef) ?? 0;
    return {
      id: m.id,
      modelID: m.id,
      providerID: ACP_PROVIDER_ID,
      type: "chat",
      family: inferModelFamily(m, referenceFamily),
      name: m.name,
      package: "aisdk:agy-client",
      settings: {
        opencodeAgyClientBridgeGeneration: bridgeGeneration,
        cache: { warming: false },
      },
      capabilities: { tools: true, temperature: false, input: ["text", "image", "pdf"], output: ["text"] },
      variants: m.variants.map((v) => {
        const effort = typeof v.thoughtLevel === "string" && v.thoughtLevel.trim() ? v.thoughtLevel.trim() : undefined;
        return effort ? { id: v.id, settings: { effort } } : { id: v.id };
      }),
      time: { released },
      cost: Array.isArray(pricingRef?.cost) ? pricingRef.cost : [],
      status: m.deprecated ? "deprecated" : "active",
      enabled: true,
      limit: { context, output: 0 },
    };
  });
}

const SETTINGS_STORAGE_KEY = "opencode-agy-client:settings:v1";

const INTERNAL_MCP_SERVER_NAMES = new Set([
  "code",
  "opencode",
  "opencode-code-mode",
  "opencode-skill",
  "opencode-subagent",
  "opencode-delegate",
  "opencode-worktree",
]);

const VALID_SETTINGS_SECTIONS = new Set<AgySettingsSection>([
  "tui",
  "gui",
  "updates",
  "codeMode",
  "skills",
  "worktrees",
  "quotaBridge",
  "authMethod",
  "mcpForward",
]);

const REFRESH_REQUIRED_SETTING_KEYS = new Set([
  "codeMode.enabled",
  "codeMode.mcpAllow",
  "codeMode.mcpDeny",
  "skills",
  "worktrees",
  "authMethod",
  "mcpForward.enabled",
  "mcpForward.allow",
  "mcpForward.deny",
]);

interface StoredSettingsOverrides {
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
    token?: string;
  };
  authMethod?: AgyAuthMethodSetting;
  mcpForward?: {
    enabled?: boolean;
    allow?: string[];
    deny?: string[];
  };
}

interface BasePluginSettings {
  readonly effective: AgyEffectiveSettings;
  readonly tuiBaseEnabled: boolean;
  readonly configQuotaToken?: string;
}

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

function parseBasePluginSettings(rawOpts: Record<string, any>): BasePluginSettings {
  const tuiOpts = resolveTuiOptions(rawOpts);
  const guiOpts = resolveGuiOptions(rawOpts);
  const rawUpdates = isPlainRecord(rawOpts.updates) ? rawOpts.updates : undefined;
  const rawCodeMode: CodeModeOptions | undefined =
    rawOpts.codeMode === true
      ? { enabled: true }
      : rawOpts.codeMode === false
        ? { enabled: false }
        : isPlainRecord(rawOpts.codeMode)
          ? (rawOpts.codeMode as CodeModeOptions)
          : undefined;
  const normalizedCodeMode = normalizeCodeModeOptions(rawCodeMode);
  const rawMcpForward = isPlainRecord(rawOpts.mcpForward) ? rawOpts.mcpForward : undefined;
  const rawQuotaBridge = isPlainRecord(rawOpts.quotaBridge) ? rawOpts.quotaBridge : undefined;
  const configQuotaToken =
    typeof rawQuotaBridge?.token === "string" && rawQuotaBridge.token.length >= 32 ? rawQuotaBridge.token : undefined;
  const authMethod = normalizeAuthMethodValue(rawOpts.authMethod) ?? "";

  return {
    tuiBaseEnabled: tuiOpts.enabled,
    configQuotaToken,
    effective: {
      tui: {
        quotaIndicator: tuiOpts.quotaIndicator,
        sidebar: tuiOpts.sidebar,
        commands: tuiOpts.commands,
      },
      gui: {
        quotaPill: guiOpts.quotaPill,
        commands: guiOpts.commands,
      },
      updates: {
        autoCheck: rawUpdates?.autoCheck !== false,
      },
      codeMode: {
        enabled: normalizedCodeMode.enabled,
        mcpAllow: [...normalizedCodeMode.mcpAllow],
        mcpDeny: [...normalizedCodeMode.mcpDeny],
      },
      skills: rawOpts.skills !== false,
      worktrees: rawOpts.worktrees !== false,
      quotaBridge: {
        enabled: rawQuotaBridge?.enabled !== false,
      },
      authMethod,
      mcpForward: {
        enabled: rawMcpForward?.enabled !== false,
        allow: normalizeStringList(rawMcpForward?.allow),
        deny: normalizeStringList(rawMcpForward?.deny),
      },
    },
  };
}

function sanitizeStoredOverrides(raw: unknown): StoredSettingsOverrides {
  if (!isPlainRecord(raw)) return {};
  const out: StoredSettingsOverrides = {};

  if (isPlainRecord(raw.tui)) {
    const tui: NonNullable<StoredSettingsOverrides["tui"]> = {};
    if (isQuotaIndicatorValue(raw.tui.quotaIndicator)) tui.quotaIndicator = raw.tui.quotaIndicator;
    if (typeof raw.tui.sidebar === "boolean") tui.sidebar = raw.tui.sidebar;
    if (typeof raw.tui.commands === "boolean") tui.commands = raw.tui.commands;
    if (Object.keys(tui).length > 0) out.tui = tui;
  }

  if (isPlainRecord(raw.gui)) {
    const gui: NonNullable<StoredSettingsOverrides["gui"]> = {};
    if (typeof raw.gui.quotaPill === "boolean") gui.quotaPill = raw.gui.quotaPill;
    if (typeof raw.gui.commands === "boolean") gui.commands = raw.gui.commands;
    if (Object.keys(gui).length > 0) out.gui = gui;
  }

  if (isPlainRecord(raw.updates)) {
    if (typeof raw.updates.autoCheck === "boolean") {
      out.updates = { autoCheck: raw.updates.autoCheck };
    }
  }

  if (isPlainRecord(raw.codeMode)) {
    const codeMode: NonNullable<StoredSettingsOverrides["codeMode"]> = {};
    if (typeof raw.codeMode.enabled === "boolean") codeMode.enabled = raw.codeMode.enabled;
    if (Array.isArray(raw.codeMode.mcpAllow)) codeMode.mcpAllow = normalizeStringList(raw.codeMode.mcpAllow);
    if (Array.isArray(raw.codeMode.mcpDeny)) codeMode.mcpDeny = normalizeStringList(raw.codeMode.mcpDeny);
    if (Object.keys(codeMode).length > 0) out.codeMode = codeMode;
  }

  if (typeof raw.skills === "boolean") out.skills = raw.skills;
  if (typeof raw.worktrees === "boolean") out.worktrees = raw.worktrees;

  if (isPlainRecord(raw.quotaBridge)) {
    const quotaBridge: NonNullable<StoredSettingsOverrides["quotaBridge"]> = {};
    if (typeof raw.quotaBridge.enabled === "boolean") quotaBridge.enabled = raw.quotaBridge.enabled;
    if (typeof raw.quotaBridge.token === "string" && raw.quotaBridge.token.length >= 32) {
      quotaBridge.token = raw.quotaBridge.token;
    }
    if (Object.keys(quotaBridge).length > 0) out.quotaBridge = quotaBridge;
  }

  const authMethod = normalizeAuthMethodValue(raw.authMethod);
  if (authMethod !== undefined) out.authMethod = authMethod;

  if (isPlainRecord(raw.mcpForward)) {
    const mcpForward: NonNullable<StoredSettingsOverrides["mcpForward"]> = {};
    if (typeof raw.mcpForward.enabled === "boolean") mcpForward.enabled = raw.mcpForward.enabled;
    if (Array.isArray(raw.mcpForward.allow)) mcpForward.allow = normalizeStringList(raw.mcpForward.allow);
    if (Array.isArray(raw.mcpForward.deny)) mcpForward.deny = normalizeStringList(raw.mcpForward.deny);
    if (Object.keys(mcpForward).length > 0) out.mcpForward = mcpForward;
  }

  return out;
}

function pruneEmptyOverrides(overrides: StoredSettingsOverrides): StoredSettingsOverrides {
  const next: StoredSettingsOverrides = {};
  if (overrides.tui && Object.keys(overrides.tui).length > 0) next.tui = { ...overrides.tui };
  if (overrides.gui && Object.keys(overrides.gui).length > 0) next.gui = { ...overrides.gui };
  if (overrides.updates && Object.keys(overrides.updates).length > 0) next.updates = { ...overrides.updates };
  if (overrides.codeMode && Object.keys(overrides.codeMode).length > 0) {
    next.codeMode = {
      ...(overrides.codeMode.enabled !== undefined ? { enabled: overrides.codeMode.enabled } : {}),
      ...(overrides.codeMode.mcpAllow !== undefined ? { mcpAllow: [...overrides.codeMode.mcpAllow] } : {}),
      ...(overrides.codeMode.mcpDeny !== undefined ? { mcpDeny: [...overrides.codeMode.mcpDeny] } : {}),
    };
  }
  if (overrides.skills !== undefined) next.skills = overrides.skills;
  if (overrides.worktrees !== undefined) next.worktrees = overrides.worktrees;
  if (overrides.quotaBridge && Object.keys(overrides.quotaBridge).length > 0) {
    next.quotaBridge = {
      ...(overrides.quotaBridge.enabled !== undefined ? { enabled: overrides.quotaBridge.enabled } : {}),
      ...(overrides.quotaBridge.token !== undefined ? { token: overrides.quotaBridge.token } : {}),
    };
  }
  if (overrides.authMethod !== undefined) next.authMethod = overrides.authMethod;
  if (overrides.mcpForward && Object.keys(overrides.mcpForward).length > 0) {
    next.mcpForward = {
      ...(overrides.mcpForward.enabled !== undefined ? { enabled: overrides.mcpForward.enabled } : {}),
      ...(overrides.mcpForward.allow !== undefined ? { allow: [...overrides.mcpForward.allow] } : {}),
      ...(overrides.mcpForward.deny !== undefined ? { deny: [...overrides.mcpForward.deny] } : {}),
    };
  }
  return next;
}

function toPublicOverrides(overrides: StoredSettingsOverrides): AgySettingsOverrides {
  const out: {
    tui?: { quotaIndicator?: AgyQuotaIndicatorSetting; sidebar?: boolean; commands?: boolean };
    gui?: { quotaPill?: boolean; commands?: boolean };
    updates?: { autoCheck?: boolean };
    codeMode?: { enabled?: boolean; mcpAllow?: readonly string[]; mcpDeny?: readonly string[] };
    skills?: boolean;
    worktrees?: boolean;
    quotaBridge?: { enabled?: boolean; hasTokenOverride?: boolean };
    authMethod?: AgyAuthMethodSetting;
    mcpForward?: { enabled?: boolean; allow?: readonly string[]; deny?: readonly string[] };
  } = {};

  if (overrides.tui && Object.keys(overrides.tui).length > 0) out.tui = { ...overrides.tui };
  if (overrides.gui && Object.keys(overrides.gui).length > 0) out.gui = { ...overrides.gui };
  if (overrides.updates && Object.keys(overrides.updates).length > 0) out.updates = { ...overrides.updates };
  if (overrides.codeMode && Object.keys(overrides.codeMode).length > 0) {
    out.codeMode = {
      ...(overrides.codeMode.enabled !== undefined ? { enabled: overrides.codeMode.enabled } : {}),
      ...(overrides.codeMode.mcpAllow !== undefined ? { mcpAllow: [...overrides.codeMode.mcpAllow] } : {}),
      ...(overrides.codeMode.mcpDeny !== undefined ? { mcpDeny: [...overrides.codeMode.mcpDeny] } : {}),
    };
  }
  if (overrides.skills !== undefined) out.skills = overrides.skills;
  if (overrides.worktrees !== undefined) out.worktrees = overrides.worktrees;
  if (overrides.quotaBridge) {
    const qb: { enabled?: boolean; hasTokenOverride?: boolean } = {};
    if (overrides.quotaBridge.enabled !== undefined) qb.enabled = overrides.quotaBridge.enabled;
    if (typeof overrides.quotaBridge.token === "string" && overrides.quotaBridge.token.length >= 32) {
      qb.hasTokenOverride = true;
    }
    if (Object.keys(qb).length > 0) out.quotaBridge = qb;
  }
  if (overrides.authMethod !== undefined) out.authMethod = overrides.authMethod;
  if (overrides.mcpForward && Object.keys(overrides.mcpForward).length > 0) {
    out.mcpForward = {
      ...(overrides.mcpForward.enabled !== undefined ? { enabled: overrides.mcpForward.enabled } : {}),
      ...(overrides.mcpForward.allow !== undefined ? { allow: [...overrides.mcpForward.allow] } : {}),
      ...(overrides.mcpForward.deny !== undefined ? { deny: [...overrides.mcpForward.deny] } : {}),
    };
  }
  return out;
}

function mergeEffectiveSettings(base: BasePluginSettings, overrides: StoredSettingsOverrides): AgyEffectiveSettings {
  return {
    tui: {
      quotaIndicator: overrides.tui?.quotaIndicator !== undefined ? overrides.tui.quotaIndicator : base.effective.tui.quotaIndicator,
      sidebar: overrides.tui?.sidebar !== undefined ? overrides.tui.sidebar : base.effective.tui.sidebar,
      commands: overrides.tui?.commands !== undefined ? overrides.tui.commands : base.effective.tui.commands,
    },
    gui: {
      quotaPill: overrides.gui?.quotaPill !== undefined ? overrides.gui.quotaPill : base.effective.gui.quotaPill,
      commands: overrides.gui?.commands !== undefined ? overrides.gui.commands : base.effective.gui.commands,
    },
    updates: {
      autoCheck: overrides.updates?.autoCheck !== undefined ? overrides.updates.autoCheck : base.effective.updates.autoCheck,
    },
    codeMode: {
      enabled: overrides.codeMode?.enabled !== undefined ? overrides.codeMode.enabled : base.effective.codeMode.enabled,
      mcpAllow: overrides.codeMode?.mcpAllow !== undefined ? [...overrides.codeMode.mcpAllow] : [...base.effective.codeMode.mcpAllow],
      mcpDeny: overrides.codeMode?.mcpDeny !== undefined ? [...overrides.codeMode.mcpDeny] : [...base.effective.codeMode.mcpDeny],
    },
    skills: overrides.skills !== undefined ? overrides.skills : base.effective.skills,
    worktrees: overrides.worktrees !== undefined ? overrides.worktrees : base.effective.worktrees,
    quotaBridge: {
      enabled:
        overrides.quotaBridge?.enabled !== undefined ? overrides.quotaBridge.enabled : base.effective.quotaBridge.enabled,
    },
    authMethod: overrides.authMethod !== undefined ? overrides.authMethod : base.effective.authMethod,
    mcpForward: {
      enabled:
        overrides.mcpForward?.enabled !== undefined ? overrides.mcpForward.enabled : base.effective.mcpForward.enabled,
      allow: overrides.mcpForward?.allow !== undefined ? [...overrides.mcpForward.allow] : [...base.effective.mcpForward.allow],
      deny: overrides.mcpForward?.deny !== undefined ? [...overrides.mcpForward.deny] : [...base.effective.mcpForward.deny],
    },
  };
}

function diffEffectiveSettings(
  prev: AgyEffectiveSettings,
  next: AgyEffectiveSettings,
  prevToken: string | undefined,
  nextToken: string | undefined,
): string[] {
  const changed: string[] = [];
  if (prev.tui.quotaIndicator !== next.tui.quotaIndicator) changed.push("tui.quotaIndicator");
  if (prev.tui.sidebar !== next.tui.sidebar) changed.push("tui.sidebar");
  if (prev.tui.commands !== next.tui.commands) changed.push("tui.commands");
  if (prev.gui.quotaPill !== next.gui.quotaPill) changed.push("gui.quotaPill");
  if (prev.gui.commands !== next.gui.commands) changed.push("gui.commands");
  if (prev.updates.autoCheck !== next.updates.autoCheck) changed.push("updates.autoCheck");
  if (prev.codeMode.enabled !== next.codeMode.enabled) changed.push("codeMode.enabled");
  if (!sameStringList(prev.codeMode.mcpAllow, next.codeMode.mcpAllow)) changed.push("codeMode.mcpAllow");
  if (!sameStringList(prev.codeMode.mcpDeny, next.codeMode.mcpDeny)) changed.push("codeMode.mcpDeny");
  if (prev.skills !== next.skills) changed.push("skills");
  if (prev.worktrees !== next.worktrees) changed.push("worktrees");
  if (prev.quotaBridge.enabled !== next.quotaBridge.enabled) changed.push("quotaBridge.enabled");
  if (prevToken !== nextToken) changed.push("quotaBridge.token");
  if (prev.authMethod !== next.authMethod) changed.push("authMethod");
  if (prev.mcpForward.enabled !== next.mcpForward.enabled) changed.push("mcpForward.enabled");
  if (!sameStringList(prev.mcpForward.allow, next.mcpForward.allow)) changed.push("mcpForward.allow");
  if (!sameStringList(prev.mcpForward.deny, next.mcpForward.deny)) changed.push("mcpForward.deny");
  return changed;
}

function resolveQuotaBridgeTokenState(
  base: BasePluginSettings,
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
  if (typeof storedToken === "string" && storedToken.length >= 32) {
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
  if (typeof base.configQuotaToken === "string" && base.configQuotaToken.length >= 32) {
    return {
      info: {
        configured: true,
        source: "config",
        readOnly: false,
        masked: maskSecretToken(base.configQuotaToken),
      },
      effectiveToken: base.configQuotaToken,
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

function buildAvailableMcpServers(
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

/** Context the OpenCode v2 host passes to `Plugin.define` setup. */
type OpenCodePluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0];

/** Context this plugin binds to: `aisdk` hooks, integration connect/connection status, and session hooks. */
type AgyPluginContext = OpenCodePluginContext & {
  readonly aisdk: OpenCodePluginContext["aisdk"];
  readonly integration: OpenCodePluginContext["integration"];
  readonly session: OpenCodePluginContext["session"];
};

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx: AgyPluginContext) {
    const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const rawOpts: Record<string, any> = ctx.options && typeof ctx.options === "object" ? ctx.options : {};
    const baseSettings = parseBasePluginSettings(rawOpts);
    let storedOverrides: StoredSettingsOverrides = sanitizeStoredOverrides(
      typeof ctx.storage?.get === "function" ? await ctx.storage.get(SETTINGS_STORAGE_KEY).catch(() => undefined) : undefined,
    );
    let effectiveSettings: AgyEffectiveSettings = mergeEffectiveSettings(baseSettings, storedOverrides);
    let settingsUpdatedAt = Date.now();
    const getEffectiveTuiOptions = () => ({
      enabled:
        baseSettings.tuiBaseEnabled ||
        effectiveSettings.tui.commands ||
        effectiveSettings.tui.sidebar ||
        effectiveSettings.tui.quotaIndicator !== false,
      commands: effectiveSettings.tui.commands,
      quotaIndicator: effectiveSettings.tui.quotaIndicator,
      sidebar: effectiveSettings.tui.sidebar,
    });
    const toBridgeCodeMode = (settings: AgyEffectiveSettings): CodeModeOptions => ({
      enabled: settings.codeMode.enabled,
      mcpAllow: [...settings.codeMode.mcpAllow],
      mcpDeny: [...settings.codeMode.mcpDeny],
    });
    const toBridgeMcpForward = (settings: AgyEffectiveSettings): McpForwardOptions => ({
      enabled: settings.mcpForward.enabled,
      allow: [...settings.mcpForward.allow],
      deny: [...settings.mcpForward.deny],
    });
    let stopped = false;
    let bridgeRef: AgySessionBridge | undefined;
    let openCodeMcpServers: ReadonlyArray<readonly [string, any]> = [];
    let mcpTransformRegistration: { readonly dispose?: () => Promise<void> } | undefined;
    if (typeof ctx.mcp?.transform === "function") {
      mcpTransformRegistration = await Promise.resolve(
        ctx.mcp.transform((editor: any) => {
          const rawList = typeof editor?.list === "function" ? editor.list() : [];
          openCodeMcpServers = Array.isArray(rawList)
            ? rawList.map(([name, cfg]: readonly [string, any]) => {
                try {
                  return [name, structuredClone(cfg)] as const;
                } catch {
                  return [name, cfg] as const;
                }
              })
            : [];
          if (bridgeRef && !stopped) {
            void bridgeRef.reconcileCodeModeMcpClients().catch(() => {});
          }
        }),
      ).catch(() => undefined);
    }
    let setupComplete = false;
    let websearchDisabled = false;
    let websearchProbedAfterSetup = false;
    let websearchProbePromise: Promise<boolean> | undefined;
    let ignoreWebsearchEventsUntil = 0;
    const probeWebsearchDisabled = async (): Promise<boolean> => {
      if (stopped || typeof ctx.websearch?.transform !== "function") return websearchDisabled;
      if (websearchProbePromise) return websearchProbePromise;
      websearchProbePromise = (async () => {
        let observed = false;
        let sawCallback = false;
        let reg: { readonly dispose?: () => Promise<void> } | undefined;
        ignoreWebsearchEventsUntil = Date.now() + 1_000;
        try {
          reg = await Promise.resolve(
            ctx.websearch.transform((editor: any) => {
              sawCallback = true;
              observed = editor?.default?.get?.() === false;
            }),
          ).catch(() => undefined);
        } finally {
          if (typeof reg?.dispose === "function") {
            await reg.dispose().catch(() => {});
          }
          ignoreWebsearchEventsUntil = Date.now() + 500;
        }
        if (sawCallback) {
          websearchDisabled = observed;
          if (setupComplete) websearchProbedAfterSetup = true;
        }
        return websearchDisabled;
      })().finally(() => {
        websearchProbePromise = undefined;
      });
      return websearchProbePromise;
    };
    const extractProviderID = (model: unknown): string | undefined => {
      if (typeof model === "string") {
        const trimmed = model.trim();
        const sep = trimmed.indexOf("/");
        if (sep > 0) return trimmed.slice(0, sep).trim() || undefined;
        return undefined;
      }
      if (model && typeof model === "object") {
        const providerID = (model as { providerID?: unknown }).providerID;
        if (typeof providerID === "string" && providerID.trim()) return providerID.trim();
      }
      return undefined;
    };

    const resolveSessionProviderID = async (sessionID: string): Promise<string | undefined> => {
      let raw: any;
      if (typeof ctx.session?.get === "function") {
        raw = await Promise.resolve(ctx.session.get({ sessionID })).catch(() => undefined);
      }
      const session: any = raw?.data && typeof raw.data === "object" ? raw.data : raw;
      const fromSession = extractProviderID(session?.model);
      if (fromSession) return fromSession;
      const agentID = typeof session?.agent === "string" ? session.agent.trim() : "";
      if (agentID && typeof ctx.agent?.get === "function") {
        const rawAgent: any = await Promise.resolve(ctx.agent.get({ agentID })).catch(() => undefined);
        const agent: any = rawAgent?.data && typeof rawAgent.data === "object" ? rawAgent.data : rawAgent;
        const fromAgent = extractProviderID(agent?.model);
        if (fromAgent) return fromAgent;
      }
      let defaultProvider: string | undefined;
      if (typeof ctx.model?.transform === "function") {
        const reg: any = await Promise.resolve(ctx.model.transform((editor: any) => {
          defaultProvider = extractProviderID(editor?.default?.get?.());
        })).catch(() => undefined);
        if (typeof reg?.dispose === "function") {
          await reg.dispose().catch(() => {});
        }
      }
      return defaultProvider;
    };

    let subagentBroker: SubagentBroker | undefined;
    let subagentWarning: string | undefined;
    try {
      subagentBroker = new SubagentBroker(
        // `SubagentBroker` declares `session.interrupt` as `Promise<void>`; the OpenCode v2 client returns a response.
        ctx as any,
        ctx.location.directory,
        { resolveSessionProviderID },
      );
      await subagentBroker.hydrateReloadCancelledChildren().catch(() => {});
    } catch (error) {
      subagentWarning = error instanceof Error ? error.message : String(error);
    }

    type AgyRpcRegistration = {
      readonly events: { readonly emit: (...args: any[]) => Promise<void> };
      readonly dispose: () => Promise<void>;
    };
    let rpcRegistration: AgyRpcRegistration | undefined;
    const emitQuotaUpdated = (
      entries: readonly {
        readonly name: string;
        readonly percentRemaining: number;
        readonly label: string;
        readonly resetTimeIso?: string;
      }[],
      text: string,
      updatedAt = Date.now(),
    ): Promise<void> =>
      rpcRegistration?.events
        .emit("quota_updated", {
          count: entries.length,
          text,
          entries: entries.map((entry) => ({
            name: entry.name,
            percentRemaining: entry.percentRemaining,
            label: entry.label,
            ...(entry.resetTimeIso !== undefined ? { resetTimeIso: entry.resetTimeIso } : {}),
          })),
          updatedAt,
        })
        .catch(() => {}) ?? Promise.resolve();
    const emitStateChanged = (state: AgyBlockState): void => {
      void rpcRegistration?.events.emit("state_changed", state).catch(() => {});
    };

    const bridge = new AgySessionBridge(ctx, ctx.location.directory, {
      authMethod: effectiveSettings.authMethod || (typeof rawOpts.authMethod === "string" ? rawOpts.authMethod : undefined),
      codeMode: toBridgeCodeMode(effectiveSettings),
      mcpForward: toBridgeMcpForward(effectiveSettings),
      getOpenCodeMcpServers: () => openCodeMcpServers,
      isWebsearchDisabled: () => websearchDisabled,
      refreshWebsearchDisabled: probeWebsearchDisabled,
      needsWebsearchRefresh: () => setupComplete && !websearchProbedAfterSetup,
      subagentBroker,
      subagentWarning,
      resolveSessionProviderID,
      onBlockStateChanged: emitStateChanged,
      skills: effectiveSettings.skills,
      worktrees: effectiveSettings.worktrees,
    });
    bridgeRef = bridge;
    await bridge.hydrateCatalog().catch((err) => {
      bridge.addStartupWarning("model catalog", scrubSecrets(err instanceof Error ? err.message : String(err)));
    });
    await bridge.refreshCodeModeWebsearchState().catch(() => {});

    const quotaBridgeRaw =
      rawOpts.quotaBridge && typeof rawOpts.quotaBridge === "object" ? (rawOpts.quotaBridge as Record<string, unknown>) : undefined;
    let quotaBridgePort: number | undefined;
    if (quotaBridgeRaw && quotaBridgeRaw.port !== undefined) {
      const p = quotaBridgeRaw.port;
      if (typeof p === "number" && Number.isInteger(p) && p >= 0 && p <= 65535) {
        quotaBridgePort = p;
      } else {
        const shown = typeof p === "string" || typeof p === "number" ? ` "${scrubSecrets(String(p))}"` : "";
        bridge.addStartupWarning(
          "quota bridge",
          `Invalid quotaBridge.port${shown}; ignoring it and using the default port resolution.`,
        );
      }
    }
    if (quotaBridgeRaw && quotaBridgeRaw.token !== undefined) {
      const t = quotaBridgeRaw.token;
      if (typeof t !== "string" || t.length < 32) {
        bridge.addStartupWarning("quota bridge", "Invalid quotaBridge.token; ignoring it and using the default token resolution.");
      }
    }

    let quotaBridgeHandle: AgyQuotaBridgeHandle | undefined;
    let appliedQuotaBridgeExplicitToken: string | undefined;
    const getExternalEnvQuotaToken = (): string | undefined => {
      const raw = process.env[QUOTA_BRIDGE_TOKEN_ENV];
      if (typeof raw !== "string" || !raw.trim()) return undefined;
      if (quotaBridgeHandle?.wroteEnvToken && raw === quotaBridgeHandle.token) return undefined;
      return raw;
    };
    const reconcileQuotaBridge = async (options?: { readonly recordStartupWarning?: boolean }): Promise<void> => {
      const enabled = effectiveSettings.quotaBridge.enabled;
      const externalEnvToken = getExternalEnvQuotaToken();
      const tokenState = resolveQuotaBridgeTokenState(baseSettings, storedOverrides, externalEnvToken);
      const desiredExplicitToken = externalEnvToken ? undefined : tokenState.effectiveToken;

      if (!enabled) {
        if (quotaBridgeHandle) {
          const prev = quotaBridgeHandle;
          quotaBridgeHandle = undefined;
          appliedQuotaBridgeExplicitToken = undefined;
          await prev.close().catch(() => {});
        }
        bridge.setQuotaBridgeInfo({ enabled: false, active: false });
        return;
      }

      const needsRestart =
        !quotaBridgeHandle ||
        !quotaBridgeHandle.active ||
        appliedQuotaBridgeExplicitToken !== desiredExplicitToken;
      if (!needsRestart) return;

      if (quotaBridgeHandle) {
        const prev = quotaBridgeHandle;
        quotaBridgeHandle = undefined;
        appliedQuotaBridgeExplicitToken = undefined;
        await prev.close().catch(() => {});
      }
      if (stopped) return;

      try {
        const handle = await startAgyQuotaBridge({
          getAgyVersion: () => bridge.getAgyVersion(),
          authMethod: effectiveSettings.authMethod || undefined,
          resolveAuth: async () => {
            const auth = await bridge.resolveAuth();
            return { authMethod: auth.method, apiKey: auth.apiKey, identity: auth.identity };
          },
          getQuotaPauseReason: (identity) => bridge.checkGlobalBlockReason(identity),
          onQuotaFetched: ({ entries, text, updatedAt }) => emitQuotaUpdated(entries, text, updatedAt),
          port: quotaBridgePort,
          token: desiredExplicitToken,
        });
        if (stopped) {
          await handle.close().catch(() => {});
          return;
        }
        quotaBridgeHandle = handle;
        appliedQuotaBridgeExplicitToken = desiredExplicitToken;
        bridge.setQuotaBridgeInfo({
          enabled: true,
          active: handle.active,
          port: handle.port,
          url: handle.url,
          requestedPort: handle.requestedPort,
          ...(handle.requestedPort !== handle.port ? { fallback: true } : {}),
        });
      } catch (err) {
        if (options?.recordStartupWarning) {
          bridge.addStartupWarning("quota bridge", scrubSecrets(err instanceof Error ? err.message : String(err)));
        }
        bridge.setQuotaBridgeInfo({ enabled: true, active: false });
      }
    };
    await reconcileQuotaBridge({ recordStartupWarning: true });

    let providerFallbackEnabled = false;

    if (typeof ctx.integration?.transform === "function") {
      await ctx.integration.transform((editor: any) => {
        editor.update(ACP_PROVIDER_ID, (integration: any) => {
          integration.name = "Antigravity Client (ACP)";
        });
        editor.method.update({
          integrationID: ACP_PROVIDER_ID,
          method: { id: "oauth-personal", type: "external", label: "Google login (personal, via agy)" },
        });
        editor.method.update({
          integrationID: ACP_PROVIDER_ID,
          method: { id: "oauth-business", type: "external", label: "Google login (Enterprise / Workspace, via agy)" },
        });
        editor.method.update({
          integrationID: ACP_PROVIDER_ID,
          method: { type: "key", label: "Gemini API key" },
        });
        editor.method.update({
          integrationID: ACP_PROVIDER_ID,
          method: { id: "agent-platform", type: "external", label: "Vertex AI / Agent Platform (ADC)" },
        });
      });
      const migration = await bridge.migrateLegacyIntegrationConnection().catch(() => ({ fallbackEnabled: false }));
      providerFallbackEnabled = migration.fallbackEnabled;
    }

    await bridge.resolveAuth().catch(() => {});

    await ctx.provider.transform((editor: any) => {
      const pricingProvider = bridge.getPricingProviderId();
      const pricingModels = pricingProvider ? editor.get(pricingProvider)?.models : undefined;
      const googleModels = pricingProvider === "google" ? pricingModels : editor.get("google")?.models;
      if (editor.get(ACP_PROVIDER_ID)) editor.remove(ACP_PROVIDER_ID);
      const sourceConnection = bridge.getSourceConnection();
      editor.add({
        info: {
          id: ACP_PROVIDER_ID,
          name: "Antigravity Client (ACP)",
          activation: typeof ctx.integration?.transform === "function" && !providerFallbackEnabled ? "auto" : "enabled",
          integrationID: ACP_PROVIDER_ID,
          package: "aisdk:agy-client",
        },
        models: buildModelEntries(bridge.getModels(), bridgeGeneration, {
          pricingProviderId: pricingProvider,
          pricingModels,
          referenceModels: googleModels,
        }),
        ...(sourceConnection ? { sourceConnection } : {}),
      });
    });

    await bridge.syncConnectionHealth().catch(() => {});

    await ctx.aisdk.hook("sdk", (input: any) => {
      input.sdk = { languageModel: (id: string) => bridge.createLanguageModel(id) };
    }, { providerID: ACP_PROVIDER_ID });

    const isLocalCommandReportMessage = (msg: any): boolean =>
      msg?.role === "user" && Boolean(msg?.metadata?.[ACP_PROVIDER_ID]?.localStatus);

    const stripLocalCommandReportMessages = (input: any): boolean => {
      if (!Array.isArray(input?.messages) || !input.messages.some(isLocalCommandReportMessage)) return false;
      input.messages = input.messages.filter((m: any) => !isLocalCommandReportMessage(m));
      return true;
    };

    const hasNonEmptyText = (messages: readonly any[]): boolean =>
      messages.some(
        (msg: any) =>
          Array.isArray(msg?.content) &&
          msg.content.some((part: any) => part?.type === "text" && typeof part.text === "string" && part.text.trim() !== ""),
      );

    await ctx.aisdk.hook("language", (input: any) => {
      input.language = bridge.createLanguageModel(String(input.model.modelID ?? input.model.id));
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("context", (input: any) => {
      stripLocalCommandReportMessages(input);
      if (input.model?.providerID === ACP_PROVIDER_ID) {
        sanitizeForAcpModel(input.messages);
        bridge.setSessionAgent(input.sessionID, String(input.agent ?? "build"));
        bridge.setSessionInstructions(
          input.sessionID,
          extractOpenCodeInstructions(input.system, { cwd: bridge.getSessionCwd(input.sessionID) }),
        );
        bridge.setSessionSkills(input.sessionID, extractOpenCodeSkillEntries(input.system, input.messages));
        bridge.setSessionDate(input.sessionID, extractOpenCodeDate(input.system));
        input.system = [];
        input.tools = {};
      } else {
        sanitizeForNonAcpModel(input.messages);
      }
    });

    await ctx.session.hook("model.request", async (input: any) => {
      input.headers["x-opencode-session-id"] = input.sessionID;
      input.headers["x-opencode-request-kind"] = input.kind;
      input.headers["x-opencode-agent"] = input.agent;
      input.headers["x-opencode-variant"] = input.model?.variant ?? "";
      if (input.kind === "primary" && typeof ctx.session?.get === "function") {
        const raw: any = await Promise.resolve(ctx.session.get({ sessionID: input.sessionID })).catch(() => undefined);
        const session: any = raw?.data && typeof raw.data === "object" ? raw.data : raw;
        const forkID = typeof session?.fork?.sessionID === "string" ? session.fork.sessionID.trim() : "";
        if (forkID) input.headers["x-opencode-fork-session-id"] = forkID;
      }
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("compaction", (input: any) => {
      stripLocalCommandReportMessages(input);
    });

    await ctx.session.hook("generate", (input: any) => {
      stripLocalCommandReportMessages(input);
    });

    await ctx.session.hook("title", (input: any) => {
      if (stripLocalCommandReportMessages(input) && !hasNonEmptyText(input.messages) && input.result === undefined) {
        input.result = "";
      }
    });

    await ctx.session.hook("title", (input: any) => {
      if (input.result !== undefined) return;
      const sid = typeof input.sessionID === "string" && input.sessionID ? input.sessionID : undefined;
      const knownAcpTitle = bridge.getKnownAcpTitle(sid);
      if (knownAcpTitle) {
        input.result = knownAcpTitle;
        return;
      }
      const fallback = summarizeTitleFromMessages(input.messages);
      if (fallback) {
        bridge.markAutoTitle(sid, fallback);
        input.result = fallback;
      }
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("compaction", async (input: any) => {
      if (input.result) return;
      const res = await bridge.compactSession(input.sessionID).catch(() => ({ compacted: false, summary: "" }));
      input.result = res.compacted
        ? { summary: res.summary, metadata: { [ACP_PROVIDER_ID]: { localStatus: true, nativeCompacted: true } } }
        : {
            summary: "Antigravity manages conversation context natively inside its ACP session; OpenCode local compaction was skipped.",
            metadata: { [ACP_PROVIDER_ID]: { localStatus: true, compactionSkipped: true } },
          };
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session.hook("retry", (input: any) => {
      input.decision = { retry: false };
    }, { providerID: ACP_PROVIDER_ID });

    await ctx.session
      .hook("experimental.idle", async (input: any) => {
        const sid = typeof input?.sessionID === "string" ? input.sessionID : "";
        const bgCount = Array.isArray(input?.background) ? input.background.length : 0;
        await bridge.retireIdleChildSession(sid, bgCount).catch(() => {});
      })
      .catch(() => {});

    if (typeof ctx.session?.hook === "function") {
      try {
        await Promise.resolve(
          ctx.session.hook("fork", async (input: any) => {
            const sid = typeof input?.sessionID === "string" ? input.sessionID.trim() : "";
            if (!sid || typeof ctx.session?.get !== "function") return;
            const raw: any = await Promise.resolve(ctx.session.get({ sessionID: sid })).catch(() => undefined);
            const session: any = raw?.data && typeof raw.data === "object" ? raw.data : raw;
            const fork = session?.fork;
            if (!fork || typeof fork !== "object") return;
            const parentID =
              typeof fork.sessionID === "string" && fork.sessionID.trim()
                ? fork.sessionID.trim()
                : typeof fork.parentID === "string" && fork.parentID.trim()
                  ? fork.parentID.trim()
                  : "";
            if (!parentID) return;
            const boundary = fork.boundary && typeof fork.boundary === "object" ? fork.boundary : undefined;
            const dir = session?.location?.directory ?? session?.directory;
            const cwd = typeof dir === "string" ? dir.trim() : "";
            await bridge
              .handleSessionForked(sid, {
                parentID,
                boundary,
                ...(cwd ? { cwd } : {}),
              })
              .catch(() => {});
          }),
        ).catch(() => {});
      } catch {}
    }

    const extractCommandArgs = (input: any): string =>
      typeof input?.prompt?.text === "string"
        ? input.prompt.text
        : typeof input?.text === "string"
          ? input.text
          : typeof input?.arguments === "string"
            ? input.arguments
            : "";

    const fetchAndBroadcastQuota = async (options?: { readonly timeoutMs?: number }) => {
      const auth = await bridge.resolveAuth().catch(() => undefined);
      const block = await bridge.checkGlobalBlockState(auth?.identity).catch(() => ({ kind: "none" as const }));
      if (block.kind !== "none") {
        return {
          ok: false as const,
          blocked: true as const,
          block,
          message: block.message ?? "Antigravity quota check is paused.",
        };
      }
      const authMethod = auth?.method ?? (effectiveSettings.authMethod || undefined);
      try {
        const snapshot = await fetchAgyQuotaStructured({
          authMethod,
          apiKey: auth?.apiKey,
          agyVersion: bridge.getAgyVersion(),
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
        const text = formatAgyQuotaBuckets(snapshot.buckets);
        const entries = toQuotaV1Payload(snapshot.buckets).entries.map((entry) => ({
          name: entry.name,
          percentRemaining: entry.percentRemaining,
          label: entry.label,
          ...(entry.resetTimeIso !== undefined ? { resetTimeIso: entry.resetTimeIso } : {}),
        }));
        await emitQuotaUpdated(entries, text);
        return { ok: true as const, text, entries };
      } catch (err) {
        const message = scrubSecrets(
          err instanceof Error ? err.message : String(err),
          auth?.apiKey ? [auth.apiKey] : undefined,
        );
        return { ok: false as const, blocked: false as const, message };
      }
    };

    if (typeof ctx.command?.transform === "function") {
      const emitCommandOutput = async (sessionID: any, commandName: string, text: string, resolvedProviderID?: string) => {
        if (typeof sessionID !== "string" || !sessionID) {
          return;
        }
        const providerID = resolvedProviderID ?? (await resolveSessionProviderID(sessionID));
        if (providerID === ACP_PROVIDER_ID && typeof ctx.session?.synthetic === "function") {
          bridge.setPendingCommandReply(sessionID, commandName, text);
          try {
            await ctx.session.synthetic({ sessionID, text: `/${commandName}`, description: `opencode-agy-client /${commandName}`, resume: true });
            return;
          } catch {
            bridge.consumePendingCommandReply(sessionID);
          }
        }
        if (typeof ctx.session?.wait === "function") {
          await Promise.resolve(ctx.session.wait({ sessionID })).catch(() => {});
        }
        const reportText = `/${commandName}\n\n${text}`;
        const reportMeta = { [ACP_PROVIDER_ID]: { localStatus: true, command: commandName } };
        if (typeof ctx.session?.prompt === "function") {
          await Promise.resolve(
            ctx.session.prompt({ sessionID, text: reportText, metadata: reportMeta, delivery: "steer", resume: false }),
          ).catch(() => {});
        } else if (typeof ctx.session?.synthetic === "function") {
          await Promise.resolve(
            ctx.session.synthetic({
              sessionID,
              text: reportText,
              description: `opencode-agy-client /${commandName}`,
              metadata: reportMeta,
              delivery: "steer",
              resume: false,
            }),
          ).catch(() => {});
        }
      };
      const forwardAcpWorkflowCommand = async (input: any, cmd: { readonly name: string; readonly acpCommand: string }) => {
        const sessionID = input?.sessionID;
        if (typeof sessionID !== "string" || !sessionID) return;
        const providerID = await resolveSessionProviderID(sessionID);
        if (providerID !== ACP_PROVIDER_ID) {
          await emitCommandOutput(
            sessionID,
            cmd.name,
            `/${cmd.name} requires an agy-client/* model. Switch this session's model to Antigravity to run /${cmd.acpCommand}.`,
            providerID,
          );
          return;
        }
        const trimmedArgs = extractCommandArgs(input).trim();
        const promptText = trimmedArgs ? `/${cmd.acpCommand} ${trimmedArgs}` : `/${cmd.acpCommand}`;
        const promptInput = input?.prompt && typeof input.prompt === "object" ? input.prompt : undefined;
        const delivery = input?.delivery !== undefined ? { delivery: input.delivery } : {};
        if (typeof ctx.session?.prompt === "function") {
          await ctx.session
            .prompt({ ...promptInput, sessionID, text: promptText, ...delivery })
            .catch(() => {});
          return;
        }
        if (typeof ctx.session?.synthetic === "function") {
          await ctx.session
            .synthetic({ sessionID, text: promptText, description: `opencode-agy-client /${cmd.name}`, resume: true, ...delivery })
            .catch(() => {});
        }
      };
      await ctx.command.transform((editor: any) => {
        editor.add({
          name: "agy-status",
          description: "Show opencode-agy-client runtime, session, and bridge status (pass 'verbose' for diagnostics).",
          execute: async (input: any) => {
            await bridge.resolveAuth().catch(() => {});
            const verbose = /(?:^|\s)(?:--verbose|-v|verbose)(?:\s|$)/i.test(extractCommandArgs(input).trim());
            if (!websearchProbedAfterSetup) {
              await bridge.refreshCodeModeWebsearchState().catch(() => {});
            }
            await emitCommandOutput(input?.sessionID, "agy-status", bridge.getStatusMarkdown(input?.sessionID, { verbose }));
          },
        });
        editor.add({
          name: "agy-quota",
          description: "Show formatted Antigravity model quota from agy usage.",
          execute: async (input: any) => {
            const result = await fetchAndBroadcastQuota();
            const output = result.ok
              ? result.text
              : result.blocked
                ? result.message
                : `Failed to fetch Antigravity quota: ${result.message}`;
            await emitCommandOutput(input?.sessionID, "agy-quota", output);
          },
        });
        editor.add({
          name: "agy-refresh",
          description: "Refresh the current session's Antigravity ACP session while preserving OpenCode chat history.",
          execute: async (input: any) => {
            if (input?.sessionID) await bridge.resetSession(input.sessionID, { reason: "Refreshed by /agy-refresh" });
            await emitCommandOutput(input?.sessionID, "agy-refresh", "Antigravity ACP session refreshed. Your OpenCode chat history is preserved; the next message will start a fresh ACP session with a handoff of recent turns (up to 64 KB).");
          },
        });
        for (const cmd of ACP_WORKFLOW_COMMANDS) {
          if (typeof editor.get === "function" && editor.get(cmd.name)) continue;
          editor.add({
            name: cmd.name,
            description: cmd.description,
            execute: (input: any) => forwardAcpWorkflowCommand(input, cmd),
          });
        }
      });
    }

    let settingsMutationQueue: Promise<void> = Promise.resolve();
    const enqueueSettingsMutation = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = settingsMutationQueue.then(fn, fn);
      settingsMutationQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const loadAvailableMcpServers = async (): Promise<AgyAvailableMcpServer[]> => {
      const liveList =
        typeof ctx.mcp?.list === "function"
          ? await Promise.resolve(ctx.mcp.list()).catch(() => undefined)
          : undefined;
      return buildAvailableMcpServers(openCodeMcpServers, liveList);
    };

    const buildCurrentSettingsSnapshot = async (): Promise<AgySettingsSnapshot> => {
      const externalEnvToken = getExternalEnvQuotaToken();
      const tokenState = resolveQuotaBridgeTokenState(baseSettings, storedOverrides, externalEnvToken);
      const availableMcpServers = await loadAvailableMcpServers();
      return {
        effective: mergeEffectiveSettings(baseSettings, storedOverrides),
        overrides: toPublicOverrides(storedOverrides),
        quotaBridgeToken: tokenState.info,
        availableMcpServers,
        updatedAt: settingsUpdatedAt,
      };
    };

    const persistOverrides = async (nextOverrides: StoredSettingsOverrides): Promise<void> => {
      const pruned = pruneEmptyOverrides(nextOverrides);
      if (Object.keys(pruned).length === 0) {
        if (typeof ctx.storage?.remove === "function") {
          await ctx.storage.remove(SETTINGS_STORAGE_KEY);
        } else if (typeof ctx.storage?.set === "function") {
          await ctx.storage.set(SETTINGS_STORAGE_KEY, {});
        }
        return;
      }
      if (typeof ctx.storage?.set === "function") {
        await ctx.storage.set(SETTINGS_STORAGE_KEY, pruned as any);
      }
    };

    const applyUpdatedOverrides = async (
      nextOverridesRaw: StoredSettingsOverrides,
    ): Promise<{ readonly snapshot: AgySettingsSnapshot; readonly requiresRefresh: boolean; readonly changedKeys: string[] }> => {
      const externalEnvToken = getExternalEnvQuotaToken();
      const prevEffective = effectiveSettings;
      const prevToken = resolveQuotaBridgeTokenState(baseSettings, storedOverrides, externalEnvToken).effectiveToken;
      const nextOverrides = pruneEmptyOverrides(nextOverridesRaw);
      const nextEffective = mergeEffectiveSettings(baseSettings, nextOverrides);
      const nextToken = resolveQuotaBridgeTokenState(baseSettings, nextOverrides, externalEnvToken).effectiveToken;
      const changedKeys = diffEffectiveSettings(prevEffective, nextEffective, prevToken, nextToken);

      await persistOverrides(nextOverrides);
      storedOverrides = nextOverrides;
      effectiveSettings = nextEffective;
      if (changedKeys.length > 0) {
        settingsUpdatedAt = Date.now();
      }

      const requiresRefresh = changedKeys.some((key) => REFRESH_REQUIRED_SETTING_KEYS.has(key));
      if (requiresRefresh) {
        await bridge.updateRuntimeConfig({
          authMethod: effectiveSettings.authMethod || undefined,
          codeMode: toBridgeCodeMode(effectiveSettings),
          mcpForward: toBridgeMcpForward(effectiveSettings),
          skills: effectiveSettings.skills,
          worktrees: effectiveSettings.worktrees,
        });
      }
      if (changedKeys.includes("quotaBridge.enabled") || changedKeys.includes("quotaBridge.token")) {
        await reconcileQuotaBridge();
      }

      const snapshot = await buildCurrentSettingsSnapshot();
      if (changedKeys.length > 0) {
        await rpcRegistration?.events
          .emit("settings_changed", {
            ...snapshot,
            requiresRefresh,
            changedKeys,
          })
          .catch(() => {});
      }
      return { snapshot, requiresRefresh, changedKeys };
    };

    const applyPatchToOverrides = (
      current: StoredSettingsOverrides,
      patch: AgyUpdateSettingsInput,
    ):
      | { readonly ok: true; readonly next: StoredSettingsOverrides }
      | { readonly ok: false; readonly code: AgySettingsErrorCode; readonly message: string } => {
      if (!isPlainRecord(patch)) {
        return { ok: false, code: "invalid_input", message: "Settings update payload must be an object." };
      }
      const next: StoredSettingsOverrides = pruneEmptyOverrides(current);

      if (patch.tui !== undefined) {
        if (!isPlainRecord(patch.tui)) {
          return { ok: false, code: "invalid_input", message: "tui settings must be an object." };
        }
        const tui = { ...(next.tui ?? {}) };
        if (patch.tui.quotaIndicator !== undefined) {
          if (!isQuotaIndicatorValue(patch.tui.quotaIndicator)) {
            return { ok: false, code: "invalid_input", message: 'tui.quotaIndicator must be "auto", true, or false.' };
          }
          tui.quotaIndicator = patch.tui.quotaIndicator;
        }
        if (patch.tui.sidebar !== undefined) {
          if (typeof patch.tui.sidebar !== "boolean") {
            return { ok: false, code: "invalid_input", message: "tui.sidebar must be a boolean." };
          }
          tui.sidebar = patch.tui.sidebar;
        }
        if (patch.tui.commands !== undefined) {
          if (typeof patch.tui.commands !== "boolean") {
            return { ok: false, code: "invalid_input", message: "tui.commands must be a boolean." };
          }
          tui.commands = patch.tui.commands;
        }
        next.tui = tui;
      }

      if (patch.gui !== undefined) {
        if (!isPlainRecord(patch.gui)) {
          return { ok: false, code: "invalid_input", message: "gui settings must be an object." };
        }
        const gui = { ...(next.gui ?? {}) };
        if (patch.gui.quotaPill !== undefined) {
          if (typeof patch.gui.quotaPill !== "boolean") {
            return { ok: false, code: "invalid_input", message: "gui.quotaPill must be a boolean." };
          }
          gui.quotaPill = patch.gui.quotaPill;
        }
        if (patch.gui.commands !== undefined) {
          if (typeof patch.gui.commands !== "boolean") {
            return { ok: false, code: "invalid_input", message: "gui.commands must be a boolean." };
          }
          gui.commands = patch.gui.commands;
        }
        next.gui = gui;
      }

      if (patch.updates !== undefined) {
        if (!isPlainRecord(patch.updates)) {
          return { ok: false, code: "invalid_input", message: "updates settings must be an object." };
        }
        const updates = { ...(next.updates ?? {}) };
        if (patch.updates.autoCheck !== undefined) {
          if (typeof patch.updates.autoCheck !== "boolean") {
            return { ok: false, code: "invalid_input", message: "updates.autoCheck must be a boolean." };
          }
          updates.autoCheck = patch.updates.autoCheck;
        }
        next.updates = updates;
      }

      if (patch.codeMode !== undefined) {
        if (!isPlainRecord(patch.codeMode)) {
          return { ok: false, code: "invalid_input", message: "codeMode settings must be an object." };
        }
        const codeMode = { ...(next.codeMode ?? {}) };
        if (patch.codeMode.enabled !== undefined) {
          if (typeof patch.codeMode.enabled !== "boolean") {
            return { ok: false, code: "invalid_input", message: "codeMode.enabled must be a boolean." };
          }
          codeMode.enabled = patch.codeMode.enabled;
        }
        if (patch.codeMode.mcpAllow !== undefined) {
          if (!Array.isArray(patch.codeMode.mcpAllow)) {
            return { ok: false, code: "invalid_input", message: "codeMode.mcpAllow must be an array of server names." };
          }
          codeMode.mcpAllow = normalizeStringList(patch.codeMode.mcpAllow);
        }
        if (patch.codeMode.mcpDeny !== undefined) {
          if (!Array.isArray(patch.codeMode.mcpDeny)) {
            return { ok: false, code: "invalid_input", message: "codeMode.mcpDeny must be an array of server names." };
          }
          codeMode.mcpDeny = normalizeStringList(patch.codeMode.mcpDeny);
        }
        next.codeMode = codeMode;
      }

      if (patch.skills !== undefined) {
        if (typeof patch.skills !== "boolean") {
          return { ok: false, code: "invalid_input", message: "skills must be a boolean." };
        }
        next.skills = patch.skills;
      }

      if (patch.worktrees !== undefined) {
        if (typeof patch.worktrees !== "boolean") {
          return { ok: false, code: "invalid_input", message: "worktrees must be a boolean." };
        }
        next.worktrees = patch.worktrees;
      }

      if (patch.authMethod !== undefined) {
        const normalizedAuth = normalizeAuthMethodValue(patch.authMethod);
        if (normalizedAuth === undefined) {
          return {
            ok: false,
            code: "invalid_auth_method",
            message:
              'authMethod must be "", "oauth-personal", "oauth-business", "gemini-api-key", or "agent-platform".',
          };
        }
        next.authMethod = normalizedAuth;
      }

      if (patch.mcpForward !== undefined) {
        if (!isPlainRecord(patch.mcpForward)) {
          return { ok: false, code: "invalid_input", message: "mcpForward settings must be an object." };
        }
        const mcpForward = { ...(next.mcpForward ?? {}) };
        if (patch.mcpForward.enabled !== undefined) {
          if (typeof patch.mcpForward.enabled !== "boolean") {
            return { ok: false, code: "invalid_input", message: "mcpForward.enabled must be a boolean." };
          }
          mcpForward.enabled = patch.mcpForward.enabled;
        }
        if (patch.mcpForward.allow !== undefined) {
          if (!Array.isArray(patch.mcpForward.allow)) {
            return { ok: false, code: "invalid_input", message: "mcpForward.allow must be an array of server names." };
          }
          mcpForward.allow = normalizeStringList(patch.mcpForward.allow);
        }
        if (patch.mcpForward.deny !== undefined) {
          if (!Array.isArray(patch.mcpForward.deny)) {
            return { ok: false, code: "invalid_input", message: "mcpForward.deny must be an array of server names." };
          }
          mcpForward.deny = normalizeStringList(patch.mcpForward.deny);
        }
        next.mcpForward = mcpForward;
      }

      if (patch.quotaBridge !== undefined) {
        if (!isPlainRecord(patch.quotaBridge)) {
          return { ok: false, code: "invalid_input", message: "quotaBridge settings must be an object." };
        }
        const quotaBridge = { ...(next.quotaBridge ?? {}) };
        if (patch.quotaBridge.enabled !== undefined) {
          if (typeof patch.quotaBridge.enabled !== "boolean") {
            return { ok: false, code: "invalid_input", message: "quotaBridge.enabled must be a boolean." };
          }
          quotaBridge.enabled = patch.quotaBridge.enabled;
        }
        if (patch.quotaBridge.token !== undefined) {
          if (getExternalEnvQuotaToken()) {
            return {
              ok: false,
              code: "token_env_locked",
              message: `quotaBridge.token is read-only while ${QUOTA_BRIDGE_TOKEN_ENV} is set in the environment.`,
            };
          }
          if (patch.quotaBridge.token === null || patch.quotaBridge.token === "") {
            delete quotaBridge.token;
          } else if (typeof patch.quotaBridge.token === "string") {
            if (patch.quotaBridge.token.length < 32) {
              return {
                ok: false,
                code: "invalid_token",
                message: "quotaBridge.token must be at least 32 characters (or empty/null to clear).",
              };
            }
            quotaBridge.token = patch.quotaBridge.token;
          } else {
            return {
              ok: false,
              code: "invalid_token",
              message: "quotaBridge.token must be a string (at least 32 characters) or null.",
            };
          }
        }
        next.quotaBridge = quotaBridge;
      }

      return { ok: true, next: pruneEmptyOverrides(next) };
    };

    const applyResetToOverrides = (
      current: StoredSettingsOverrides,
      input: AgyResetSettingsInput | undefined,
    ):
      | { readonly ok: true; readonly next: StoredSettingsOverrides }
      | { readonly ok: false; readonly code: AgySettingsErrorCode; readonly message: string } => {
      if (input !== undefined && !isPlainRecord(input)) {
        return { ok: false, code: "invalid_input", message: "resetSettings input must be an object." };
      }
      const sections = Array.isArray(input?.sections) ? input.sections : [];
      const keys = Array.isArray(input?.keys) ? input.keys : [];
      if (sections.length === 0 && keys.length === 0) {
        return { ok: true, next: {} };
      }

      const next: StoredSettingsOverrides = pruneEmptyOverrides(current);
      const deleteSection = (section: AgySettingsSection): void => {
        delete next[section];
      };

      for (const rawSection of sections) {
        if (typeof rawSection !== "string" || !VALID_SETTINGS_SECTIONS.has(rawSection as AgySettingsSection)) {
          return { ok: false, code: "invalid_input", message: `Unknown settings section "${String(rawSection)}".` };
        }
        deleteSection(rawSection as AgySettingsSection);
      }

      for (const rawKey of keys) {
        const key = typeof rawKey === "string" ? rawKey.trim() : "";
        if (!key) continue;
        if (VALID_SETTINGS_SECTIONS.has(key as AgySettingsSection)) {
          deleteSection(key as AgySettingsSection);
          continue;
        }
        const [section, field, extra] = key.split(".");
        if (extra !== undefined || !field) {
          return { ok: false, code: "invalid_input", message: `Unknown settings key "${key}".` };
        }
        if (section === "tui" && (field === "quotaIndicator" || field === "sidebar" || field === "commands")) {
          if (next.tui) delete next.tui[field];
        } else if (section === "gui" && (field === "quotaPill" || field === "commands")) {
          if (next.gui) delete next.gui[field];
        } else if (section === "updates" && field === "autoCheck") {
          if (next.updates) delete next.updates.autoCheck;
        } else if (section === "codeMode" && (field === "enabled" || field === "mcpAllow" || field === "mcpDeny")) {
          if (next.codeMode) delete next.codeMode[field];
        } else if (section === "quotaBridge" && (field === "enabled" || field === "token")) {
          if (next.quotaBridge) delete next.quotaBridge[field];
        } else if (section === "mcpForward" && (field === "enabled" || field === "allow" || field === "deny")) {
          if (next.mcpForward) delete next.mcpForward[field];
        } else {
          return { ok: false, code: "invalid_input", message: `Unknown settings key "${key}".` };
        }
      }

      return { ok: true, next: pruneEmptyOverrides(next) };
    };

    if (typeof ctx.rpc?.register === "function") {
      try {
        rpcRegistration = await ctx.rpc.register(AgyRpc, {
          status: async (input: any) => {
            const sessionID = typeof input?.sessionID === "string" && input.sessionID ? input.sessionID : undefined;
            const verbose = input?.verbose === true;
            if (!websearchProbedAfterSetup) {
              await bridge.refreshCodeModeWebsearchState().catch(() => {});
            }
            const auth = await bridge.resolveAuth().catch(() => undefined);
            const block = await bridge.checkGlobalBlockState(auth?.identity).catch(() => ({ kind: "none" as const }));
            const agyVersion = bridge.getAgyVersion();
            return {
              summary: bridge.getStatusSummary(sessionID, { verbose }),
              markdown: bridge.getStatusMarkdown(sessionID, { verbose }),
              ...(agyVersion ? { agyVersion } : {}),
              modelCount: bridge.getModels().length,
              activeSessionCount: bridge.getActiveSessionCount(),
              apiKeyAuth: bridge.isApiKeyAuth(),
              tui: getEffectiveTuiOptions(),
              block,
            };
          },
          quota: async (_input: any, rpcContext: any) => {
            const result = await fetchAndBroadcastQuota({ timeoutMs: 10_000 });
            if (!result.ok) {
              if (result.blocked) {
                return rpcContext.error("quota_failed", result.message, {
                  message: result.message,
                  kind: result.block.kind,
                  ...(result.block.untilMs !== undefined ? { untilMs: result.block.untilMs } : {}),
                });
              }
              return rpcContext.error("quota_failed", result.message, { message: result.message, kind: "none" });
            }
            return { text: result.text, entries: result.entries };
          },
          reset: async (input: any) => {
            const sessionID = typeof input?.sessionID === "string" ? input.sessionID.trim() : "";
            if (!sessionID) return { reset: false, sessionID };
            await bridge.resetSession(sessionID, { reason: "RPC reset" });
            await rpcRegistration?.events.emit("session_reset", { sessionID }).catch(() => {});
            return { reset: true, sessionID };
          },
          getSettings: async () => {
            return buildCurrentSettingsSnapshot();
          },
          updateSettings: async (input: any, rpcContext: any) => {
            return enqueueSettingsMutation(async () => {
              const applied = applyPatchToOverrides(storedOverrides, input as AgyUpdateSettingsInput);
              if (applied.ok === false) {
                return rpcContext.error("settings_error", applied.message, {
                  message: applied.message,
                  code: applied.code,
                });
              }
              try {
                const { snapshot, requiresRefresh, changedKeys } = await applyUpdatedOverrides(applied.next);
                return {
                  ...snapshot,
                  requiresRefresh,
                  changedKeys,
                };
              } catch (err) {
                const message = scrubSecrets(err instanceof Error ? err.message : String(err));
                return rpcContext.error("settings_error", message, {
                  message,
                  code: "storage_failed",
                });
              }
            });
          },
          resetSettings: async (input: any, rpcContext: any) => {
            return enqueueSettingsMutation(async () => {
              const applied = applyResetToOverrides(storedOverrides, input as AgyResetSettingsInput | undefined);
              if (applied.ok === false) {
                return rpcContext.error("settings_error", applied.message, {
                  message: applied.message,
                  code: applied.code,
                });
              }
              try {
                const { snapshot, requiresRefresh, changedKeys } = await applyUpdatedOverrides(applied.next);
                return {
                  ...snapshot,
                  requiresRefresh,
                  changedKeys,
                };
              } catch (err) {
                const message = scrubSecrets(err instanceof Error ? err.message : String(err));
                return rpcContext.error("settings_error", message, {
                  message,
                  code: "storage_failed",
                });
              }
            });
          },
        });
      } catch (err) {
        bridge.addStartupWarning("rpc", scrubSecrets(err instanceof Error ? err.message : String(err)));
      }
    }

    const lifecycleAbort = new AbortController();
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    let disposePromise: Promise<void> | undefined;
    const reconnectDelays = [250, 1_000, 3_000, 5_000] as const;
    const disposePlugin = (opts?: { readonly allowHandover?: boolean }): Promise<void> => {
      const allowHandover = opts?.allowHandover === true && !isTempDirectory(ctx.location?.directory);
      if (disposePromise) {
        if (opts?.allowHandover === false && typeof ctx.location?.directory === "string") {
          return disposePromise.then(() => clearReloadHandoverForLocation(ctx.location.directory).catch(() => {}));
        }
        return disposePromise;
      }
      stopped = true;
      if (resumeTimer) clearTimeout(resumeTimer);
      lifecycleAbort.abort();
      disposePromise = (async () => {
        await settingsMutationQueue.catch(() => {});
        await mcpTransformRegistration?.dispose?.().catch(() => {});
        await rpcRegistration?.dispose().catch(() => {});
        await subagentBroker?.dispose().catch(() => {});
        await bridge.disposeAll({ allowHandover });
        if (!allowHandover && typeof ctx.location?.directory === "string") {
          await clearReloadHandoverForLocation(ctx.location.directory).catch(() => {});
        }
        await quotaBridgeHandle?.close().catch(() => {});
      })();
      return disposePromise;
    };
    const normalizeLocationDir = (dir: unknown): string | undefined => {
      if (typeof dir !== "string" || !dir.trim()) return undefined;
      const resolved = path.resolve(dir.trim());
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const normalizeWorkspaceId = (loc: any): string | undefined => {
      const raw = loc?.workspaceID ?? loc?.workspace;
      return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
    };
    const currentLocationDir = normalizeLocationDir(ctx.location?.directory);
    const currentWorkspaceId = normalizeWorkspaceId(ctx.location);
    const matchesCurrentLocation = (eventLocation: any): boolean => {
      if (!eventLocation || typeof eventLocation !== "object") return false;
      const evtDir = normalizeLocationDir(eventLocation.directory);
      if (!evtDir || !currentLocationDir || evtDir !== currentLocationDir) return false;
      return normalizeWorkspaceId(eventLocation) === currentWorkspaceId;
    };
    if (typeof ctx.event?.subscribe === "function") {
      void (async () => {
        let attempt = 0;
        while (!stopped && !lifecycleAbort.signal.aborted) {
          let received = false;
          try {
            const events = ctx.event.subscribe({
              types: [
                "agent.updated", "model.updated", "provider.updated", "config.updated", "websearch.updated",
                "credential.switched", "credential.updated",
                "session.execution.interrupted", "session.execution.failed", "session.deleted", "session.archived",
                "session.model.selected", "session.agent.selected", "session.renamed", "session.revert.staged", "session.revert.cleared",
                "session.revert.committed", "session.forked", "session.moved",
                "form.replied", "form.cancelled", "mcp.status.changed", "location.shutdown",
              ],
              signal: lifecycleAbort.signal,
            });
            for await (const evt of events) {
              if (stopped || lifecycleAbort.signal.aborted) break;
              if (evt.type === "location.shutdown") {
                received = true;
                if (matchesCurrentLocation(evt?.location)) {
                  void disposePlugin({ allowHandover: false });
                  break;
                }
                continue;
              }
              if (evt.type === "websearch.updated") {
                received = true;
                if (Date.now() >= ignoreWebsearchEventsUntil) {
                  await bridge.refreshCodeModeWebsearchState().catch(() => {});
                }
                continue;
              }
              if (evt.type === "agent.updated" || evt.type === "model.updated" || evt.type === "provider.updated" || evt.type === "config.updated") {
                received = true;
                await subagentBroker?.handleEvent(evt).catch(() => {});
                if (evt.type === "config.updated") {
                  await bridge.refreshCodeModeWebsearchState().catch(() => {});
                }
                continue;
              }
              if (evt.type === "mcp.status.changed") {
                received = true;
                await bridge.reconcileCodeModeMcpClients().catch(() => {});
                const serverName = typeof evt?.data?.server === "string" ? evt.data.server.trim() : "";
                bridge.invalidateCodeModeMcpTools(serverName || undefined);
                continue;
              }
              if (evt.type === "form.replied" || evt.type === "form.cancelled") {
                received = true;
                try {
                  bridge.handleFormEvent(evt);
                } catch {}
                continue;
              }
              if (evt.type === "credential.switched" || evt.type === "credential.updated") {
                received = true;
                const integrationID = typeof evt?.data?.integrationID === "string" ? evt.data.integrationID : undefined;
                const reloadedByCredentialChange = await bridge.handleCredentialChanged(integrationID).catch(() => false);
                if (providerFallbackEnabled) {
                  const activeConn = await ctx.integration?.connection?.active?.(ACP_PROVIDER_ID).catch(() => undefined);
                  if (activeConn) {
                    providerFallbackEnabled = false;
                    if (!reloadedByCredentialChange) await ctx.provider.reload().catch(() => {});
                  }
                }
                continue;
              }
              const sid = evt?.data?.sessionID;
              if (typeof sid !== "string" || !sid) continue;
              received = true;
              try {
                await subagentBroker?.handleEvent(evt);
                if (evt.type === "session.deleted") await bridge.deleteSession(sid);
                else if (evt.type === "session.archived") await bridge.disposeSessionProcess(sid);
                else if (evt.type === "session.model.selected" && evt?.data?.model?.providerID !== ACP_PROVIDER_ID) {
                  await bridge.disposeSessionProcess(sid);
                } else if (evt.type === "session.renamed") bridge.handleSessionRenamed(sid, evt?.data?.title);
                else if (evt.type === "session.revert.staged") bridge.markRevertStaged(sid, true);
                else if (evt.type === "session.revert.cleared") bridge.markRevertStaged(sid, false);
                else if (evt.type === "session.revert.committed") await bridge.handleRevertCommitted(sid);
                else if (evt.type === "session.forked") await bridge.handleSessionForked(sid, evt?.data);
                else if (evt.type === "session.moved") await bridge.handleSessionMoved(sid, evt?.data?.location?.directory);
                else if ((evt.type === "session.execution.interrupted" || evt.type === "session.execution.failed") && bridge.hasSession(sid)) {
                  await bridge.handleInterrupt(sid, evt.type === "session.execution.interrupted" ? "Interrupted by user" : "Session execution failed");
                }
              } catch {}
            }
            if (received) attempt = 0;
          } catch {}
          if (stopped || lifecycleAbort.signal.aborted) break;
          const ms = reconnectDelays[Math.min(attempt, reconnectDelays.length - 1)];
          attempt = Math.min(attempt + 1, reconnectDelays.length - 1);
          await new Promise<void>((resolve) => {
            if (lifecycleAbort.signal.aborted) return resolve();
            const timer = setTimeout(() => { lifecycleAbort.signal.removeEventListener("abort", finish); resolve(); }, ms);
            const finish = () => { clearTimeout(timer); resolve(); };
            timer.unref?.();
            lifecycleAbort.signal.addEventListener("abort", finish, { once: true });
          });
        }
      })();
    }

    resumeTimer = setTimeout(() => {
      if (stopped) return;
      void Promise.allSettled([subagentBroker?.restoreInterruptedRuns(), bridge.resumeInterruptedTurns()]);
    }, 300);
    resumeTimer.unref?.();

    if (bridge.canStartEmptyCatalogProbe()) {
      queueMicrotask(() => {
        if (stopped) return;
        void bridge.maybeStartEmptyCatalogProbe().catch(() => {});
      });
    }

    setupComplete = true;
    return () => disposePlugin({ allowHandover: !isTempDirectory(ctx.location?.directory) });
  },
});

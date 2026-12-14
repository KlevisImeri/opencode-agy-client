import { Rpc } from "@opencode/plugin/rpc";
import { AGY_RPC_EVENT_TYPES, AGY_RPC_ID } from "./rpc-events.js";

export { AGY_RPC_EVENT_TYPES, AGY_RPC_ID, QUOTA_BRIDGE_TOKEN_MIN_LENGTH } from "./rpc-events.js";

export type AgyBlockKind = "cooldown" | "tos_disabled" | "none";

export interface AgyBlockState {
  readonly kind: AgyBlockKind;
  readonly untilMs?: number;
  readonly message?: string;
}

export type AgyAuthMethodSetting = "" | "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform";
export type AgyQuotaIndicatorSetting = "auto" | boolean;
export type AgyQuotaBridgeTokenSource = "env" | "storage" | "none";
export type AgyQuotaBridgePortSource = "env" | "storage" | "default";
export type AgySettingsSection =
  | "tui"
  | "gui"
  | "updates"
  | "codeMode"
  | "skills"
  | "worktrees"
  | "quotaBridge"
  | "authMethod"
  | "mcpForward";
export type AgyAvailableMcpServerType = "local" | "remote" | "unknown";
export type AgyAvailableMcpServerStatus = "connected" | "pending" | "disabled" | "failed" | "needs_auth" | "unknown";
export type AgySettingsErrorCode =
  | "token_env_locked"
  | "invalid_token"
  | "port_env_locked"
  | "invalid_port"
  | "invalid_auth_method"
  | "invalid_input"
  | "storage_failed";

export interface AgyTuiSettings {
  readonly quotaIndicator: AgyQuotaIndicatorSetting;
  readonly sidebar: boolean;
  readonly commands: boolean;
}

export interface AgyGuiSettings {
  readonly quotaPill: boolean;
  readonly commands: boolean;
}

export interface AgyUpdatesSettings {
  readonly autoCheck: boolean;
}

export interface AgyCodeModeSettings {
  readonly enabled: boolean;
  readonly mcpAllow: readonly string[];
  readonly mcpDeny: readonly string[];
}

export interface AgyMcpForwardSettings {
  readonly enabled: boolean;
  readonly allow: readonly string[];
  readonly deny: readonly string[];
}

export interface AgyQuotaBridgeSettings {
  readonly enabled: boolean;
  readonly port: number;
}

export interface AgyQuotaBridgeTokenInfo {
  readonly configured: boolean;
  readonly source: AgyQuotaBridgeTokenSource;
  readonly readOnly: boolean;
  readonly masked?: string;
}

export interface AgyQuotaBridgePortInfo {
  readonly port: number;
  readonly source: AgyQuotaBridgePortSource;
  readonly readOnly: boolean;
}

export interface AgyEffectiveSettings {
  readonly tui: AgyTuiSettings;
  readonly gui: AgyGuiSettings;
  readonly updates: AgyUpdatesSettings;
  readonly codeMode: AgyCodeModeSettings;
  readonly skills: boolean;
  readonly worktrees: boolean;
  readonly quotaBridge: AgyQuotaBridgeSettings;
  readonly authMethod: AgyAuthMethodSetting;
  readonly mcpForward: AgyMcpForwardSettings;
}

export interface AgySettingsOverrides {
  readonly tui?: Partial<AgyTuiSettings>;
  readonly gui?: Partial<AgyGuiSettings>;
  readonly updates?: Partial<AgyUpdatesSettings>;
  readonly codeMode?: Partial<AgyCodeModeSettings>;
  readonly skills?: boolean;
  readonly worktrees?: boolean;
  readonly quotaBridge?: Partial<AgyQuotaBridgeSettings> & { readonly hasTokenOverride?: boolean };
  readonly authMethod?: AgyAuthMethodSetting;
  readonly mcpForward?: Partial<AgyMcpForwardSettings>;
}

export interface AgyAvailableMcpServer {
  readonly name: string;
  readonly type: AgyAvailableMcpServerType;
  readonly status: AgyAvailableMcpServerStatus;
  readonly disabled?: boolean;
  readonly codemode?: boolean;
  readonly codeModeEligible: boolean;
  readonly forwardEligible: boolean;
}

export interface AgySettingsSnapshot {
  readonly effective: AgyEffectiveSettings;
  readonly overrides: AgySettingsOverrides;
  readonly quotaBridgeToken: AgyQuotaBridgeTokenInfo;
  readonly quotaBridgePort: AgyQuotaBridgePortInfo;
  readonly legacyOptionsNotice?: string;
  readonly availableMcpServers: readonly AgyAvailableMcpServer[];
  readonly updatedAt: number;
}

export interface AgyUpdateSettingsInput {
  readonly tui?: Partial<AgyTuiSettings>;
  readonly gui?: Partial<AgyGuiSettings>;
  readonly updates?: Partial<AgyUpdatesSettings>;
  readonly codeMode?: Partial<AgyCodeModeSettings>;
  readonly skills?: boolean;
  readonly worktrees?: boolean;
  readonly quotaBridge?: {
    readonly enabled?: boolean;
    readonly port?: number | null;
    readonly token?: string | null;
  };
  readonly authMethod?: AgyAuthMethodSetting;
  readonly mcpForward?: Partial<AgyMcpForwardSettings>;
}

export interface AgyResetSettingsInput {
  readonly sections?: readonly AgySettingsSection[];
  readonly keys?: readonly string[];
}

export interface AgySettingsChangedEvent extends AgySettingsSnapshot {
  readonly requiresRefresh: boolean;
  readonly changedKeys: readonly string[];
}

export type AgyUpdateSettingsResult = AgySettingsChangedEvent;
export type AgyResetSettingsResult = AgySettingsChangedEvent;

const str = { type: "string" } as const;
const num = { type: "number" } as const;
const bool = { type: "boolean" } as const;
const strArr = { type: "array", items: str } as const;
const enu = <const T extends readonly string[]>(values: T) => ({ type: "string", enum: values }) as const;
const obj = <const P extends Record<string, unknown>, const R extends readonly string[] | undefined = undefined>(
  properties: P,
  required?: R,
) =>
  (required
    ? { type: "object", properties, required, additionalProperties: false }
    : { type: "object", properties, additionalProperties: false }) as R extends readonly string[]
    ? { readonly type: "object"; readonly properties: P; readonly required: R; readonly additionalProperties: false }
    : { readonly type: "object"; readonly properties: P; readonly additionalProperties: false };

const QUOTA_ENTRY_SCHEMA = obj(
  { name: str, percentRemaining: num, label: str, resetTimeIso: str },
  ["name", "percentRemaining", "label"],
);
const BLOCK_KIND_SCHEMA = enu(["cooldown", "tos_disabled", "none"]);
const BLOCK_STATE_SCHEMA = obj({ kind: BLOCK_KIND_SCHEMA, untilMs: num, message: str }, ["kind"]);
const QUOTA_INDICATOR_SCHEMA = { anyOf: [bool, enu(["auto"])] } as const;
const QUOTA_BRIDGE_PORT_SCHEMA = { type: "number", minimum: 0, maximum: 65535 } as const;
const AUTH_METHOD_SCHEMA = enu(["", "oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"]);
const SETTINGS_SECTION_SCHEMA = enu([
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

const TUI_PROPS = { quotaIndicator: QUOTA_INDICATOR_SCHEMA, sidebar: bool, commands: bool } as const;
const GUI_PROPS = { quotaPill: bool, commands: bool } as const;
const UPDATES_PROPS = { autoCheck: bool } as const;
const CODE_MODE_PROPS = { enabled: bool, mcpAllow: strArr, mcpDeny: strArr } as const;
const QUOTA_BRIDGE_BASE_PROPS = { enabled: bool, port: QUOTA_BRIDGE_PORT_SCHEMA } as const;
const MCP_FORWARD_PROPS = { enabled: bool, allow: strArr, deny: strArr } as const;

const EFFECTIVE_SETTINGS_SCHEMA = obj(
  {
    tui: obj(TUI_PROPS, ["quotaIndicator", "sidebar", "commands"]),
    gui: obj(GUI_PROPS, ["quotaPill", "commands"]),
    updates: obj(UPDATES_PROPS, ["autoCheck"]),
    codeMode: obj(CODE_MODE_PROPS, ["enabled", "mcpAllow", "mcpDeny"]),
    skills: bool,
    worktrees: bool,
    quotaBridge: obj(QUOTA_BRIDGE_BASE_PROPS, ["enabled", "port"]),
    authMethod: AUTH_METHOD_SCHEMA,
    mcpForward: obj(MCP_FORWARD_PROPS, ["enabled", "allow", "deny"]),
  },
  ["tui", "gui", "updates", "codeMode", "skills", "worktrees", "quotaBridge", "authMethod", "mcpForward"],
);

const SETTINGS_OVERRIDES_SCHEMA = obj({
  tui: obj(TUI_PROPS),
  gui: obj(GUI_PROPS),
  updates: obj(UPDATES_PROPS),
  codeMode: obj(CODE_MODE_PROPS),
  skills: bool,
  worktrees: bool,
  quotaBridge: obj({ ...QUOTA_BRIDGE_BASE_PROPS, hasTokenOverride: bool }),
  authMethod: AUTH_METHOD_SCHEMA,
  mcpForward: obj(MCP_FORWARD_PROPS),
});

const UPDATE_SETTINGS_INPUT_SCHEMA = obj({
  tui: obj(TUI_PROPS),
  gui: obj(GUI_PROPS),
  updates: obj(UPDATES_PROPS),
  codeMode: obj(CODE_MODE_PROPS),
  skills: bool,
  worktrees: bool,
  quotaBridge: obj({
    enabled: bool,
    port: { anyOf: [QUOTA_BRIDGE_PORT_SCHEMA, { type: "null" }] },
    token: { anyOf: [str, { type: "null" }] },
  }),
  authMethod: AUTH_METHOD_SCHEMA,
  mcpForward: obj(MCP_FORWARD_PROPS),
});

const SETTINGS_SNAPSHOT_PROPERTIES = {
  effective: EFFECTIVE_SETTINGS_SCHEMA,
  overrides: SETTINGS_OVERRIDES_SCHEMA,
  quotaBridgeToken: obj({ configured: bool, source: enu(["env", "storage", "none"]), readOnly: bool, masked: str }, [
    "configured",
    "source",
    "readOnly",
  ]),
  quotaBridgePort: obj({ port: QUOTA_BRIDGE_PORT_SCHEMA, source: enu(["env", "storage", "default"]), readOnly: bool }, [
    "port",
    "source",
    "readOnly",
  ]),
  legacyOptionsNotice: str,
  availableMcpServers: {
    type: "array",
    items: obj(
      {
        name: str,
        type: enu(["local", "remote", "unknown"]),
        status: enu(["connected", "pending", "disabled", "failed", "needs_auth", "unknown"]),
        disabled: bool,
        codemode: bool,
        codeModeEligible: bool,
        forwardEligible: bool,
      },
      ["name", "type", "status", "codeModeEligible", "forwardEligible"],
    ),
  },
  updatedAt: num,
} as const;

const SETTINGS_SNAPSHOT_REQUIRED = [
  "effective",
  "overrides",
  "quotaBridgeToken",
  "quotaBridgePort",
  "availableMcpServers",
  "updatedAt",
] as const;

const SETTINGS_SNAPSHOT_SCHEMA = obj(SETTINGS_SNAPSHOT_PROPERTIES, SETTINGS_SNAPSHOT_REQUIRED);
const SETTINGS_MUTATION_RESULT_SCHEMA = obj(
  { ...SETTINGS_SNAPSHOT_PROPERTIES, requiresRefresh: bool, changedKeys: strArr },
  [...SETTINGS_SNAPSHOT_REQUIRED, "requiresRefresh", "changedKeys"],
);
const SETTINGS_ERROR_SCHEMA = obj(
  {
    message: str,
    code: enu([
      "token_env_locked",
      "invalid_token",
      "port_env_locked",
      "invalid_port",
      "invalid_auth_method",
      "invalid_input",
      "storage_failed",
    ]),
  },
  ["message"],
);

/** Plugin RPC surface for `opencode-agy-client`. */
export const AgyRpc = Rpc.define({
  id: AGY_RPC_ID,
  methods: {
    status: {
      input: obj({ sessionID: str, verbose: bool }),
      output: obj(
        {
          summary: str,
          markdown: str,
          agyVersion: str,
          modelCount: num,
          activeSessionCount: num,
          apiKeyAuth: bool,
          tui: obj({ enabled: bool, commands: bool, quotaIndicator: QUOTA_INDICATOR_SCHEMA, sidebar: bool }, [
            "enabled",
            "commands",
            "quotaIndicator",
          ]),
          block: BLOCK_STATE_SCHEMA,
        },
        ["summary", "modelCount", "activeSessionCount", "apiKeyAuth"],
      ),
    },
    quota: {
      input: obj({}),
      output: obj({ text: str, entries: { type: "array", items: QUOTA_ENTRY_SCHEMA } }, ["text", "entries"]),
      errors: {
        quota_failed: obj({ message: str, kind: BLOCK_KIND_SCHEMA, untilMs: num }, ["message"]),
      },
    },
    reset: {
      input: obj({ sessionID: str }, ["sessionID"]),
      output: obj({ reset: bool, sessionID: str }, ["reset", "sessionID"]),
    },
    getSettings: { input: obj({}), output: SETTINGS_SNAPSHOT_SCHEMA },
    updateSettings: {
      input: UPDATE_SETTINGS_INPUT_SCHEMA,
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: { settings_error: SETTINGS_ERROR_SCHEMA },
    },
    resetSettings: {
      input: obj({ sections: { type: "array", items: SETTINGS_SECTION_SCHEMA }, keys: strArr }),
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: { settings_error: SETTINGS_ERROR_SCHEMA },
    },
  },
  events: {
    quota_updated: {
      schema: obj(
        { count: num, text: str, entries: { type: "array", items: QUOTA_ENTRY_SCHEMA }, updatedAt: num },
        ["count", "text", "entries", "updatedAt"],
      ),
    },
    state_changed: { schema: BLOCK_STATE_SCHEMA },
    session_reset: { schema: obj({ sessionID: str }, ["sessionID"]) },
    settings_changed: { schema: SETTINGS_MUTATION_RESULT_SCHEMA },
  },
});

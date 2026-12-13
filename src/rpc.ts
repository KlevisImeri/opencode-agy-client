import { Rpc } from "@opencode/plugin/rpc";

export type AgyBlockKind = "cooldown" | "tos_disabled" | "none";

export interface AgyBlockState {
  readonly kind: AgyBlockKind;
  readonly untilMs?: number;
  readonly message?: string;
}

export const AGY_RPC_ID = "agy-client" as const;

export const AGY_RPC_EVENT_TYPES = {
  quotaUpdated: `rpc.${AGY_RPC_ID}.quota_updated`,
  stateChanged: `rpc.${AGY_RPC_ID}.state_changed`,
  sessionReset: `rpc.${AGY_RPC_ID}.session_reset`,
  settingsChanged: `rpc.${AGY_RPC_ID}.settings_changed`,
} as const;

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
  readonly tui?: {
    readonly quotaIndicator?: AgyQuotaIndicatorSetting;
    readonly sidebar?: boolean;
    readonly commands?: boolean;
  };
  readonly gui?: {
    readonly quotaPill?: boolean;
    readonly commands?: boolean;
  };
  readonly updates?: {
    readonly autoCheck?: boolean;
  };
  readonly codeMode?: {
    readonly enabled?: boolean;
    readonly mcpAllow?: readonly string[];
    readonly mcpDeny?: readonly string[];
  };
  readonly skills?: boolean;
  readonly worktrees?: boolean;
  readonly quotaBridge?: {
    readonly enabled?: boolean;
    readonly port?: number;
    readonly hasTokenOverride?: boolean;
  };
  readonly authMethod?: AgyAuthMethodSetting;
  readonly mcpForward?: {
    readonly enabled?: boolean;
    readonly allow?: readonly string[];
    readonly deny?: readonly string[];
  };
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
  readonly tui?: {
    readonly quotaIndicator?: AgyQuotaIndicatorSetting;
    readonly sidebar?: boolean;
    readonly commands?: boolean;
  };
  readonly gui?: {
    readonly quotaPill?: boolean;
    readonly commands?: boolean;
  };
  readonly updates?: {
    readonly autoCheck?: boolean;
  };
  readonly codeMode?: {
    readonly enabled?: boolean;
    readonly mcpAllow?: readonly string[];
    readonly mcpDeny?: readonly string[];
  };
  readonly skills?: boolean;
  readonly worktrees?: boolean;
  readonly quotaBridge?: {
    readonly enabled?: boolean;
    readonly port?: number | null;
    readonly token?: string | null;
  };
  readonly authMethod?: AgyAuthMethodSetting;
  readonly mcpForward?: {
    readonly enabled?: boolean;
    readonly allow?: readonly string[];
    readonly deny?: readonly string[];
  };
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

const QUOTA_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    percentRemaining: { type: "number" },
    label: { type: "string" },
    resetTimeIso: { type: "string" },
  },
  required: ["name", "percentRemaining", "label"],
  additionalProperties: false,
} as const;

const BLOCK_KIND_SCHEMA = {
  type: "string",
  enum: ["cooldown", "tos_disabled", "none"],
} as const;

const BLOCK_STATE_SCHEMA = {
  type: "object",
  properties: {
    kind: BLOCK_KIND_SCHEMA,
    untilMs: { type: "number" },
    message: { type: "string" },
  },
  required: ["kind"],
  additionalProperties: false,
} as const;

const QUOTA_INDICATOR_SCHEMA = {
  anyOf: [{ type: "boolean" }, { type: "string", enum: ["auto"] }],
} as const;

const QUOTA_BRIDGE_PORT_SCHEMA = {
  type: "number",
  minimum: 0,
  maximum: 65535,
} as const;

const AUTH_METHOD_SCHEMA = {
  type: "string",
  enum: ["", "oauth-personal", "oauth-business", "gemini-api-key", "agent-platform"],
} as const;

const STRING_ARRAY_SCHEMA = {
  type: "array",
  items: { type: "string" },
} as const;

const SETTINGS_SECTION_SCHEMA = {
  type: "string",
  enum: ["tui", "gui", "updates", "codeMode", "skills", "worktrees", "quotaBridge", "authMethod", "mcpForward"],
} as const;

const EFFECTIVE_SETTINGS_SCHEMA = {
  type: "object",
  properties: {
    tui: {
      type: "object",
      properties: {
        quotaIndicator: QUOTA_INDICATOR_SCHEMA,
        sidebar: { type: "boolean" },
        commands: { type: "boolean" },
      },
      required: ["quotaIndicator", "sidebar", "commands"],
      additionalProperties: false,
    },
    gui: {
      type: "object",
      properties: {
        quotaPill: { type: "boolean" },
        commands: { type: "boolean" },
      },
      required: ["quotaPill", "commands"],
      additionalProperties: false,
    },
    updates: {
      type: "object",
      properties: {
        autoCheck: { type: "boolean" },
      },
      required: ["autoCheck"],
      additionalProperties: false,
    },
    codeMode: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        mcpAllow: STRING_ARRAY_SCHEMA,
        mcpDeny: STRING_ARRAY_SCHEMA,
      },
      required: ["enabled", "mcpAllow", "mcpDeny"],
      additionalProperties: false,
    },
    skills: { type: "boolean" },
    worktrees: { type: "boolean" },
    quotaBridge: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        port: QUOTA_BRIDGE_PORT_SCHEMA,
      },
      required: ["enabled", "port"],
      additionalProperties: false,
    },
    authMethod: AUTH_METHOD_SCHEMA,
    mcpForward: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        allow: STRING_ARRAY_SCHEMA,
        deny: STRING_ARRAY_SCHEMA,
      },
      required: ["enabled", "allow", "deny"],
      additionalProperties: false,
    },
  },
  required: ["tui", "gui", "updates", "codeMode", "skills", "worktrees", "quotaBridge", "authMethod", "mcpForward"],
  additionalProperties: false,
} as const;

const SETTINGS_OVERRIDES_SCHEMA = {
  type: "object",
  properties: {
    tui: {
      type: "object",
      properties: {
        quotaIndicator: QUOTA_INDICATOR_SCHEMA,
        sidebar: { type: "boolean" },
        commands: { type: "boolean" },
      },
      additionalProperties: false,
    },
    gui: {
      type: "object",
      properties: {
        quotaPill: { type: "boolean" },
        commands: { type: "boolean" },
      },
      additionalProperties: false,
    },
    updates: {
      type: "object",
      properties: {
        autoCheck: { type: "boolean" },
      },
      additionalProperties: false,
    },
    codeMode: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        mcpAllow: STRING_ARRAY_SCHEMA,
        mcpDeny: STRING_ARRAY_SCHEMA,
      },
      additionalProperties: false,
    },
    skills: { type: "boolean" },
    worktrees: { type: "boolean" },
    quotaBridge: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        port: QUOTA_BRIDGE_PORT_SCHEMA,
        hasTokenOverride: { type: "boolean" },
      },
      additionalProperties: false,
    },
    authMethod: AUTH_METHOD_SCHEMA,
    mcpForward: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        allow: STRING_ARRAY_SCHEMA,
        deny: STRING_ARRAY_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
} as const;

const QUOTA_BRIDGE_TOKEN_INFO_SCHEMA = {
  type: "object",
  properties: {
    configured: { type: "boolean" },
    source: { type: "string", enum: ["env", "storage", "none"] },
    readOnly: { type: "boolean" },
    masked: { type: "string" },
  },
  required: ["configured", "source", "readOnly"],
  additionalProperties: false,
} as const;

const QUOTA_BRIDGE_PORT_INFO_SCHEMA = {
  type: "object",
  properties: {
    port: QUOTA_BRIDGE_PORT_SCHEMA,
    source: { type: "string", enum: ["env", "storage", "default"] },
    readOnly: { type: "boolean" },
  },
  required: ["port", "source", "readOnly"],
  additionalProperties: false,
} as const;

const AVAILABLE_MCP_SERVER_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string" },
    type: { type: "string", enum: ["local", "remote", "unknown"] },
    status: { type: "string", enum: ["connected", "pending", "disabled", "failed", "needs_auth", "unknown"] },
    disabled: { type: "boolean" },
    codemode: { type: "boolean" },
    codeModeEligible: { type: "boolean" },
    forwardEligible: { type: "boolean" },
  },
  required: ["name", "type", "status", "codeModeEligible", "forwardEligible"],
  additionalProperties: false,
} as const;

const SETTINGS_SNAPSHOT_PROPERTIES = {
  effective: EFFECTIVE_SETTINGS_SCHEMA,
  overrides: SETTINGS_OVERRIDES_SCHEMA,
  quotaBridgeToken: QUOTA_BRIDGE_TOKEN_INFO_SCHEMA,
  quotaBridgePort: QUOTA_BRIDGE_PORT_INFO_SCHEMA,
  legacyOptionsNotice: { type: "string" },
  availableMcpServers: {
    type: "array",
    items: AVAILABLE_MCP_SERVER_SCHEMA,
  },
  updatedAt: { type: "number" },
} as const;

const SETTINGS_SNAPSHOT_SCHEMA = {
  type: "object",
  properties: SETTINGS_SNAPSHOT_PROPERTIES,
  required: ["effective", "overrides", "quotaBridgeToken", "quotaBridgePort", "availableMcpServers", "updatedAt"],
  additionalProperties: false,
} as const;

const SETTINGS_MUTATION_RESULT_SCHEMA = {
  type: "object",
  properties: {
    ...SETTINGS_SNAPSHOT_PROPERTIES,
    requiresRefresh: { type: "boolean" },
    changedKeys: STRING_ARRAY_SCHEMA,
  },
  required: [
    "effective",
    "overrides",
    "quotaBridgeToken",
    "quotaBridgePort",
    "availableMcpServers",
    "updatedAt",
    "requiresRefresh",
    "changedKeys",
  ],
  additionalProperties: false,
} as const;

const SETTINGS_ERROR_SCHEMA = {
  type: "object",
  properties: {
    message: { type: "string" },
    code: {
      type: "string",
      enum: [
        "token_env_locked",
        "invalid_token",
        "port_env_locked",
        "invalid_port",
        "invalid_auth_method",
        "invalid_input",
        "storage_failed",
      ],
    },
  },
  required: ["message"],
  additionalProperties: false,
} as const;

const UPDATE_SETTINGS_INPUT_SCHEMA = {
  type: "object",
  properties: {
    tui: {
      type: "object",
      properties: {
        quotaIndicator: QUOTA_INDICATOR_SCHEMA,
        sidebar: { type: "boolean" },
        commands: { type: "boolean" },
      },
      additionalProperties: false,
    },
    gui: {
      type: "object",
      properties: {
        quotaPill: { type: "boolean" },
        commands: { type: "boolean" },
      },
      additionalProperties: false,
    },
    updates: {
      type: "object",
      properties: {
        autoCheck: { type: "boolean" },
      },
      additionalProperties: false,
    },
    codeMode: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        mcpAllow: STRING_ARRAY_SCHEMA,
        mcpDeny: STRING_ARRAY_SCHEMA,
      },
      additionalProperties: false,
    },
    skills: { type: "boolean" },
    worktrees: { type: "boolean" },
    quotaBridge: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        port: { anyOf: [QUOTA_BRIDGE_PORT_SCHEMA, { type: "null" }] },
        token: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      additionalProperties: false,
    },
    authMethod: AUTH_METHOD_SCHEMA,
    mcpForward: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        allow: STRING_ARRAY_SCHEMA,
        deny: STRING_ARRAY_SCHEMA,
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
} as const;

/**
 * Plugin RPC surface for `opencode-agy-client`.
 *
 * Schemas are plain JSON Schema so the definitions carry no extra runtime dependency.
 * `status` reports bridge state (including optional Markdown and block state), `quota`
 * reports `agy usage` data, `reset` drops one session's ACP process, and `getSettings` /
 * `updateSettings` / `resetSettings` read and mutate runtime settings overrides. Emitted
 * events push fresh quota snapshots, cooldown/ToS state transitions, session resets, and
 * settings updates to subscribers.
 */
export const AgyRpc = Rpc.define({
  id: AGY_RPC_ID,
  methods: {
    status: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          verbose: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          summary: { type: "string" },
          markdown: { type: "string" },
          agyVersion: { type: "string" },
          modelCount: { type: "number" },
          activeSessionCount: { type: "number" },
          apiKeyAuth: { type: "boolean" },
          tui: {
            type: "object",
            properties: {
              enabled: { type: "boolean" },
              commands: { type: "boolean" },
              quotaIndicator: QUOTA_INDICATOR_SCHEMA,
              sidebar: { type: "boolean" },
            },
            required: ["enabled", "commands", "quotaIndicator"],
            additionalProperties: false,
          },
          block: BLOCK_STATE_SCHEMA,
        },
        required: ["summary", "modelCount", "activeSessionCount", "apiKeyAuth"],
        additionalProperties: false,
      },
    },
    quota: {
      input: {
        type: "object",
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          text: { type: "string" },
          entries: {
            type: "array",
            items: QUOTA_ENTRY_SCHEMA,
          },
        },
        required: ["text", "entries"],
        additionalProperties: false,
      },
      errors: {
        quota_failed: {
          type: "object",
          properties: {
            message: { type: "string" },
            kind: BLOCK_KIND_SCHEMA,
            untilMs: { type: "number" },
          },
          required: ["message"],
          additionalProperties: false,
        },
      },
    },
    reset: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          reset: { type: "boolean" },
          sessionID: { type: "string" },
        },
        required: ["reset", "sessionID"],
        additionalProperties: false,
      },
    },
    getSettings: {
      input: {
        type: "object",
        additionalProperties: false,
      },
      output: SETTINGS_SNAPSHOT_SCHEMA,
    },
    updateSettings: {
      input: UPDATE_SETTINGS_INPUT_SCHEMA,
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: {
        settings_error: SETTINGS_ERROR_SCHEMA,
      },
    },
    resetSettings: {
      input: {
        type: "object",
        properties: {
          sections: {
            type: "array",
            items: SETTINGS_SECTION_SCHEMA,
          },
          keys: STRING_ARRAY_SCHEMA,
        },
        additionalProperties: false,
      },
      output: SETTINGS_MUTATION_RESULT_SCHEMA,
      errors: {
        settings_error: SETTINGS_ERROR_SCHEMA,
      },
    },
  },
  events: {
    quota_updated: {
      schema: {
        type: "object",
        properties: {
          count: { type: "number" },
          text: { type: "string" },
          entries: {
            type: "array",
            items: QUOTA_ENTRY_SCHEMA,
          },
          updatedAt: { type: "number" },
        },
        required: ["count", "text", "entries", "updatedAt"],
        additionalProperties: false,
      },
    },
    state_changed: {
      schema: BLOCK_STATE_SCHEMA,
    },
    session_reset: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
    },
    settings_changed: {
      schema: SETTINGS_MUTATION_RESULT_SCHEMA,
    },
  },
});

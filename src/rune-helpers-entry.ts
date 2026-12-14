/**
 * Runtime surface of the generated `src/rune/helpers.js` bundle.
 *
 * Re-exports the shared TUI and Desktop helpers so the Rune settings page, quota pill,
 * dialogs, and validation messages stay identical across every UI entry. Rune-only
 * adapters cover the Psychoscript row contract and the plugin-list `Server.RequestAsync`
 * response shapes.
 */

import {
  AUTH_METHOD_SELECT_OPTIONS,
  GUI_PROVIDER_ID,
  MCP_ACCESS_SELECT_OPTIONS,
  TUI_QUOTA_INDICATOR_SELECT_OPTIONS,
  AGY_SETTINGS_PAGE_ID,
  applyMcpServerMode,
  buildComposerPillView as buildGuiComposerPillView,
  buildMcpServerRows,
  describeAvailableMcpServer,
  formatQuotaBridgePortDescription,
  formatQuotaBridgeTokenDescription,
  quotaIndicatorToSelectValue,
  selectValueToQuotaIndicator,
  type GuiComposerPillInput,
} from "./gui-helpers.js";
import {
  AGY_PLUGIN_ID,
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  UPDATE_CHECK_INTERVAL_MS,
  countSettingsOverrides,
  extractBlockStateFromRpcError,
  findAgyPluginInstall,
  formatBlockTransitionNotice,
  formatCompactCooldown,
  formatLocalInstallMessage,
  formatQuotaDialogMessage,
  formatRpcError,
  formatSettingsError,
  formatUpToDateMessage,
  formatUpdateAvailableMessage,
  isBlockActive,
  isRecord,
  normalizeSingleLine,
  parseBlockState,
  parseQuotaEntries,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  quotaLevel,
  shouldRunAutoUpdateCheck,
  validateQuotaBridgePortInput,
  validateQuotaBridgeTokenInput,
} from "./tui-helpers.js";
import { AGY_RPC_EVENT_TYPES } from "./rpc-events.js";

export const PROVIDER_ID = GUI_PROVIDER_ID;

export const STATE_CHANGED_EVENT = AGY_RPC_EVENT_TYPES.stateChanged;
export const QUOTA_UPDATED_EVENT = AGY_RPC_EVENT_TYPES.quotaUpdated;
export const SETTINGS_CHANGED_EVENT = AGY_RPC_EVENT_TYPES.settingsChanged;
export const SESSION_RESET_EVENT = AGY_RPC_EVENT_TYPES.sessionReset;

export { AGY_PLUGIN_ID, AGY_RPC_EVENT_TYPES, AGY_SETTINGS_PAGE_ID, QUOTA_BRIDGE_TOKEN_MIN_LENGTH, UPDATE_CHECK_INTERVAL_MS };
export { AUTH_METHOD_SELECT_OPTIONS as AUTH_METHOD_OPTIONS, MCP_ACCESS_SELECT_OPTIONS };
export { TUI_QUOTA_INDICATOR_SELECT_OPTIONS as TUI_QUOTA_INDICATOR_OPTIONS };
export { formatQuotaBridgeTokenDescription as describeQuotaBridgeToken };
export { formatQuotaBridgePortDescription as describeQuotaBridgePort };
export { extractBlockStateFromRpcError as extractRpcError };
export { formatCompactCooldown as formatCompactDuration };
export {
  applyMcpServerMode,
  buildMcpServerRows,
  countSettingsOverrides,
  describeAvailableMcpServer,
  formatBlockTransitionNotice,
  formatLocalInstallMessage,
  formatQuotaDialogMessage,
  formatRpcError,
  formatSettingsError,
  formatUpToDateMessage,
  formatUpdateAvailableMessage,
  isBlockActive,
  isRecord,
  normalizeSingleLine,
  parseBlockState,
  parseQuotaEntries,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  quotaIndicatorToSelectValue,
  quotaLevel,
  selectValueToQuotaIndicator,
  shouldRunAutoUpdateCheck,
  validateQuotaBridgePortInput,
};

/** Validates a token typed into the Rune editor, including non-string host input. */
export function validateQuotaBridgeToken(
  raw: unknown,
): { readonly ok: true; readonly token: string } | { readonly ok: false; readonly message: string } {
  if (typeof raw !== "string") {
    return {
      ok: false,
      message: `Quota Bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.`,
    };
  }
  return validateQuotaBridgeTokenInput(raw);
}

/** Adds the in-app install hint used by the Rune background update toast. */
export function formatUpdateAvailableHintMessage(version?: string): string {
  return `${formatUpdateAvailableMessage(version)} Run Antigravity: Check for updates, or open Settings > Antigravity, to install it.`;
}

/**
 * Unwraps a Rune `Server.RequestAsync` response: the `output` of a JSON success, or a
 * structured `{ type, message, data }` error carrying `quota_failed` / `settings_error` details.
 */
export function unwrapRpcPayload(method: string, response: unknown): unknown {
  const fallbackType = `rpc.${method}`;
  if (!isRecord(response)) {
    throw { type: fallbackType, message: "Antigravity request failed." };
  }
  const body = isRecord(response.json) ? response.json : undefined;
  if (response.ok === true && body) {
    if (body.output !== undefined) return body.output;
    if (isRecord(body.data) && typeof body.type !== "string") return body.data;
  }
  let type = fallbackType;
  let message = "";
  let data: unknown;
  if (body) {
    if (typeof body.message === "string") message = body.message;
    if (isRecord(body.data)) {
      data = body.data;
      if (message === "" && typeof body.data.message === "string") message = body.data.message;
    }
    if (typeof body.type === "string") type = body.type;
  }
  if (message === "" && typeof response.text === "string") message = normalizeSingleLine(response.text);
  if (message === "" && typeof response.error === "string") message = response.error;
  const error: Record<string, unknown> = {
    type,
    message: message !== "" ? message : "Antigravity request failed.",
  };
  if (data !== undefined) error.data = data;
  if (typeof response.status === "number") error.status = response.status;
  throw error;
}

type PluginEntryLike = Record<string, unknown>;

/** Unwraps `/api/plugin` list responses, including the nested `{ data: { data } }` shape. */
export function extractPluginList(plugins: unknown): PluginEntryLike[] {
  let current: unknown = plugins;
  for (let depth = 0; depth < 3; depth += 1) {
    if (Array.isArray(current)) return current.filter(isRecord);
    if (!isRecord(current)) return [];
    if (Array.isArray(current.data)) return current.data.filter(isRecord);
    current = current.data;
  }
  return [];
}

type RunePluginInstallInfo =
  | {
      readonly kind: "package";
      readonly target: string;
      readonly version?: string;
      readonly outdated: boolean;
      readonly updating?: true;
    }
  | { readonly kind: "local"; readonly path?: string }
  | { readonly kind: "other"; readonly sourceType?: string }
  | { readonly kind: "not_found" };

/** Resolves how opencode-agy-client is installed from a Rune plugin-list response. */
export function findAgyPluginInfo(plugins: unknown): RunePluginInstallInfo {
  const install = findAgyPluginInstall(extractPluginList(plugins));
  if (install.kind !== "package") return install;
  return {
    kind: "package",
    target: install.target,
    ...(install.version !== undefined ? { version: install.version } : {}),
    outdated: install.outdated,
    ...(install.updating ? { updating: true } : {}),
  };
}

const PILL_ACTION_IDS: Record<string, string> = {
  status: "status",
  "status-verbose": "statusVerbose",
  quota: "quota",
  refresh: "refreshSession",
  update: "checkForUpdates",
};

interface RunePillRow {
  readonly kind: "info" | "action";
  readonly actionId?: string;
  readonly [key: string]: unknown;
}

/**
 * Builds the Rune ComposerPill view: the shared Desktop view plus the Psychoscript
 * `kind` / `actionId` / `percent` row fields that `renderMenu` acts on.
 */
type RuneComposerPillInput = Omit<GuiComposerPillInput, "actions"> & {
  readonly actions?: GuiComposerPillInput["actions"];
};

export function buildComposerPillView(input: RuneComposerPillInput): {
  readonly label: string;
  readonly icon?: string;
  readonly tone?: string;
  readonly title?: string;
  readonly rows: RunePillRow[];
} | undefined {
  const view = buildGuiComposerPillView({
    ...input,
    actions: input.actions ?? {
      showStatus() {},
      showVerboseStatus() {},
      showQuota() {},
      refreshSession() {},
    },
  });
  if (!view) return undefined;
  const rows: RunePillRow[] = view.rows.map((row) => {
    if (row.id === "alert") return { ...row, kind: "info" };
    if (row.id.startsWith("bucket-")) {
      const entry = input.entries[Number(row.id.slice("bucket-".length))];
      const percent =
        entry && typeof entry.percentRemaining === "number"
          ? Math.round(Math.min(100, Math.max(0, entry.percentRemaining)))
          : undefined;
      return { ...row, ...(percent !== undefined ? { percent } : {}), kind: "info" };
    }
    return { ...row, kind: "action", actionId: PILL_ACTION_IDS[row.id] ?? row.id };
  });
  return {
    label: view.label,
    ...(view.icon !== undefined ? { icon: view.icon } : {}),
    ...(view.tone !== undefined ? { tone: view.tone } : {}),
    ...(view.title !== undefined ? { title: view.title } : {}),
    rows: input.actions ? rows : rows.filter((row) => row.kind === "info"),
  };
}

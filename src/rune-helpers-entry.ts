/**
 * Runtime surface of the generated `src/rune/helpers.js` bundle.
 */

export {
  AGY_COMMAND_DESCRIPTORS,
  AGY_PLUGIN_ID,
  AGY_SETTINGS_CONTROL_ROWS,
  AUTO_UPDATE_DELAY_MS,
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  QUOTA_REFRESH_INTERVAL_MS,
  UPDATE_CHECK_INTERVAL_MS,
  countSettingsOverrides,
  extractBlockStateFromRpcError as extractRpcError,
  extractPluginList,
  formatBlockTransitionNotice,
  formatCompactCooldown as formatCompactDuration,
  formatLocalInstallMessage,
  formatQuotaDialogMessage,
  formatRpcError,
  formatSettingsError,
  formatUpToDateMessage,
  formatUpdateAvailableMessage,
  isBlockActive,
  isRecord,
  nextBlockAlertState,
  normalizeSingleLine,
  parseBlockState,
  parseQuotaEntries,
  parseQuotaResponse,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  parseStatusResponse,
  quotaLevel,
  runAgyUpdateFlow,
  scheduleAutoUpdateCheck,
  shouldRunAutoUpdateCheck,
  subscribeAgyRpcEvents,
  validateQuotaBridgePortInput,
} from "./tui-helpers.js";
export {
  AGY_SETTINGS_PAGE_ID,
  AUTH_METHOD_SELECT_OPTIONS as AUTH_METHOD_OPTIONS,
  GUI_PROVIDER_ID as PROVIDER_ID,
  MCP_ACCESS_SELECT_OPTIONS,
  TUI_QUOTA_INDICATOR_SELECT_OPTIONS as TUI_QUOTA_INDICATOR_OPTIONS,
  applyMcpServerMode,
  buildMcpServerRows,
  describeAvailableMcpServer,
  formatQuotaBridgePortDescription as describeQuotaBridgePort,
  formatQuotaBridgeTokenDescription as describeQuotaBridgeToken,
  quotaIndicatorToSelectValue,
  selectValueToQuotaIndicator,
} from "./gui-helpers.js";
export { AGY_RPC_EVENT_TYPES } from "./rpc-events.js";

import { buildComposerPillView as buildGuiComposerPillView, type GuiComposerPillInput } from "./gui-helpers.js";
import {
  QUOTA_BRIDGE_TOKEN_MIN_LENGTH,
  findAgyPluginInstall,
  formatUpdateAvailableMessage,
  isRecord,
  normalizeSingleLine,
  validateQuotaBridgeTokenInput,
} from "./tui-helpers.js";
import { AGY_RPC_EVENT_TYPES } from "./rpc-events.js";

export const STATE_CHANGED_EVENT = AGY_RPC_EVENT_TYPES.stateChanged;
export const QUOTA_UPDATED_EVENT = AGY_RPC_EVENT_TYPES.quotaUpdated;
export const SETTINGS_CHANGED_EVENT = AGY_RPC_EVENT_TYPES.settingsChanged;
export const SESSION_RESET_EVENT = AGY_RPC_EVENT_TYPES.sessionReset;

export function findAgyPluginInfo(plugins: unknown) {
  const install = findAgyPluginInstall(plugins);
  if (install.kind !== "package") return install;
  return {
    kind: "package" as const,
    target: install.target,
    ...(install.version !== undefined ? { version: install.version } : {}),
    outdated: install.outdated,
    ...(install.updating ? { updating: true as const } : {}),
  };
}

export const validateQuotaBridgeToken = (raw: unknown) =>
  typeof raw === "string"
    ? validateQuotaBridgeTokenInput(raw)
    : { ok: false as const, message: `Quota Bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.` };

export const formatUpdateAvailableHintMessage = (version?: string): string =>
  `${formatUpdateAvailableMessage(version)} Run Antigravity: Check for updates, or open Settings > Antigravity, to install it.`;

export function unwrapRpcPayload(method: string, response: unknown): unknown {
  const fallbackType = `rpc.${method}`;
  if (!isRecord(response)) throw { type: fallbackType, message: "Antigravity request failed." };
  const body = isRecord(response.json) ? response.json : undefined;
  if (response.ok === true && body) {
    if (body.output !== undefined) return body.output;
    if (isRecord(body.data) && typeof body.type !== "string") return body.data;
  }
  const data = body && isRecord(body.data) ? body.data : undefined;
  const msg =
    (body && typeof body.message === "string" && body.message) ||
    (data && typeof data.message === "string" && data.message) ||
    (typeof response.text === "string" && normalizeSingleLine(response.text)) ||
    (typeof response.error === "string" && response.error) ||
    "Antigravity request failed.";
  return (() => {
    const err: Record<string, unknown> = { type: body && typeof body.type === "string" ? body.type : fallbackType, message: msg };
    if (data !== undefined) err.data = data;
    if (typeof response.status === "number") err.status = response.status;
    throw err;
  })();
}

const PILL_ACTION_IDS: Record<string, string> = {
  status: "status",
  "status-verbose": "statusVerbose",
  quota: "quota",
  refresh: "refreshSession",
  update: "checkForUpdates",
};

export function buildComposerPillView(input: Omit<GuiComposerPillInput, "actions"> & { readonly actions?: GuiComposerPillInput["actions"] }) {
  const view = buildGuiComposerPillView({
    ...input,
    actions: input.actions ?? { showStatus() {}, showVerboseStatus() {}, showQuota() {}, refreshSession() {} },
  });
  if (!view) return undefined;
  const rows = view.rows.map((row) => {
    if (row.id === "alert") return { ...row, kind: "info" as const };
    if (row.id.startsWith("bucket-")) {
      const entry = input.entries[Number(row.id.slice(7))];
      const percent =
        entry && typeof entry.percentRemaining === "number" ? Math.round(Math.min(100, Math.max(0, entry.percentRemaining))) : undefined;
      return { ...row, ...(percent !== undefined ? { percent } : {}), kind: "info" as const };
    }
    return { ...row, kind: "action" as const, actionId: PILL_ACTION_IDS[row.id] ?? row.id };
  });
  return {
    label: view.label,
    ...(view.icon !== undefined ? { icon: view.icon } : {}),
    ...(view.tone !== undefined ? { tone: view.tone } : {}),
    ...(view.title !== undefined ? { title: view.title } : {}),
    rows: input.actions ? rows : rows.filter((row) => row.kind === "info"),
  };
}

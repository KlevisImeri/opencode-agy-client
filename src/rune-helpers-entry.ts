/**
 * Runtime surface of the generated `src/rune/helpers.js` bundle.
 */

export {
  AGY_COMMAND_DESCRIPTORS,
  AGY_SETTINGS_CONTROL_ROWS,
  AUTO_UPDATE_DELAY_MS,
  QUOTA_COLOR_LEGEND,
  QUOTA_REFRESH_INTERVAL_MS,
  UPDATE_CHECK_INTERVAL_MS,
  countSettingsOverrides,
  createQuotaSequenceGuard,
  extractBlockStateFromRpcError as extractRpcError,
  extractPluginList,
  formatLocalInstallMessage,
  formatQuotaDialogMessage,
  formatRpcError,
  formatSettingsError,
  formatUpdateAvailableMessage,
  isBlockActive,
  isRecord,
  nextBlockAlertState,
  normalizeSingleLine,
  parseQuotaResponse,
  parseSettingsChangedEvent,
  parseSettingsSnapshot,
  parseStatusResponse,
  runAgyUpdateFlow,
  scheduleAutoUpdateCheck,
  shouldRunAutoUpdateCheck,
  subscribeAgyRpcEvents,
  validateQuotaBridgePortInput,
} from "./tui-helpers.js";
export {
  MCP_ACCESS_SELECT_OPTIONS,
  applyMcpServerMode,
  buildMcpServerRows,
  formatQuotaBridgePortDescription as describeQuotaBridgePort,
  formatQuotaBridgeTokenDescription as describeQuotaBridgeToken,
} from "./gui-helpers.js";
import { buildComposerPillView as buildGuiComposerPillView, type GuiComposerPillInput } from "./gui-helpers.js";
import { QUOTA_BRIDGE_TOKEN_MIN_LENGTH, describeQuotaPace, formatQuotaBadge, isRecord, normalizeSingleLine, validateQuotaBridgeTokenInput, type QuotaBadgeLevel } from "./tui-helpers.js";

export const validateQuotaBridgeToken = (raw: unknown) =>
  typeof raw === "string"
    ? validateQuotaBridgeTokenInput(raw)
    : { ok: false as const, message: `Quota Bridge token must be at least ${QUOTA_BRIDGE_TOKEN_MIN_LENGTH} characters.` };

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
  const err: Record<string, unknown> = { type: body && typeof body.type === "string" ? body.type : fallbackType, message: msg };
  if (data !== undefined) err.data = data;
  if (typeof response.status === "number") err.status = response.status;
  throw err;
}

const PILL_ACTION_IDS: Record<string, string> = { status: "status", "status-verbose": "statusVerbose", quota: "quota", refresh: "refreshSession", update: "checkForUpdates" };
const quotaLevelToRuneColor = (level: QuotaBadgeLevel): "markdown-quote" | "markdown-code" | "markdown-heading" => (level === "low" ? "markdown-heading" : level === "warn" ? "markdown-code" : "markdown-quote");

function formatPillPaceText(summary: string): string | undefined {
  if (!summary) return undefined;
  if (summary === "steady pace (lasts to reset)") return "lasts to reset";
  if (summary.startsWith("steady pace (") && summary.endsWith(")")) return summary.slice("steady pace (".length, -1);
  return summary;
}

export function buildComposerPillView(input: Omit<GuiComposerPillInput, "actions"> & { readonly actions?: GuiComposerPillInput["actions"] }) {
  const view = buildGuiComposerPillView({
    ...input,
    actions: input.actions ?? { showStatus() {}, showVerboseStatus() {}, showQuota() {}, refreshSession() {} },
  });
  if (!view) return undefined;
  const nowMs = input.nowMs ?? Date.now();
  const quotaBadge = formatQuotaBadge(input.entries, input.modelID, nowMs, { block: input.block, alert: input.alert });
  const rows = view.rows.map((row) => {
    if (row.id === "alert") return { ...row, kind: "info" as const };
    if (row.id.startsWith("bucket-")) {
      const entry = input.entries[Number(row.id.slice(7))];
      const percent = entry && typeof entry.percentRemaining === "number" ? Math.round(Math.min(100, Math.max(0, entry.percentRemaining))) : undefined;
      const pace = entry && percent !== undefined ? describeQuotaPace(percent, entry, nowMs) : undefined;
      const paceText = pace ? formatPillPaceText(pace.summary) : undefined;
      return { ...row, ...(percent !== undefined ? { percent } : {}), color: quotaLevelToRuneColor(pace?.level ?? "ok"), kind: "info" as const, ...(pace ? { tooltip: pace.tooltip } : {}), ...(paceText && pace ? { paceText, paceLevel: pace.level } : {}) };
    }
    if (row.id === "quota") {
      const { detail: _detail, tone: _tone, ...rest } = row;
      return {
        ...rest,
        label: "Refresh quota",
        icon: "refresh" as const,
        ...(input.loading ? { detail: "refreshing…" } : {}),
        keepOpen: true as const,
        kind: "action" as const,
        actionId: PILL_ACTION_IDS[row.id] ?? row.id,
      };
    }
    return { ...row, kind: "action" as const, actionId: PILL_ACTION_IDS[row.id] ?? row.id };
  });
  const capsuleTone = view.tone !== undefined ? view.tone : quotaBadge && !quotaBadge.isAlert && quotaBadge.level === "low" ? "accent" as const : undefined;
  return {
    label: view.label,
    ...(view.icon !== undefined ? { icon: view.icon } : {}),
    ...(capsuleTone !== undefined ? { tone: capsuleTone } : {}),
    ...(view.title !== undefined ? { title: view.title } : {}),
    rows: input.actions ? rows : rows.filter((row) => row.kind === "info"),
  };
}

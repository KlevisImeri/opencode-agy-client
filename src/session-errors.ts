import { APICallError } from "@ai-sdk/provider";
import { scrubSecrets } from "./binary.js";
import { classifyQuotaError, isGlobalBreakerError, isTosDisabledError, parseQuotaRetrySeconds } from "./prompt-guard.js";

export type UnifiedFinishReason = "stop" | "length" | "content-filter" | "error" | "other";

const ACP_API_ERROR_URL = "acp://agy";

export interface AcpApiCallErrorOptions {
  readonly message: string;
  readonly statusCode: number;
  readonly retryAfterSeconds?: number;
  readonly errorCode?: string;
  readonly cause?: unknown;
}

/** Builds a typed non-retryable `@ai-sdk/provider` `APICallError` for hard upstream ACP failures. */
export function createAcpApiCallError(options: AcpApiCallErrorOptions): APICallError {
  const message = scrubSecrets(options.message).trim() || "Antigravity API error";
  const retryAfterSec =
    typeof options.retryAfterSeconds === "number" && Number.isFinite(options.retryAfterSeconds) && options.retryAfterSeconds > 0
      ? Math.ceil(options.retryAfterSeconds)
      : undefined;
  return new APICallError({
    message,
    url: ACP_API_ERROR_URL,
    requestBodyValues: {},
    statusCode: options.statusCode,
    responseHeaders: {
      "content-type": "application/json",
      ...(retryAfterSec !== undefined ? { "retry-after": String(retryAfterSec) } : {}),
    },
    responseBody: JSON.stringify({ error: { message, ...(options.errorCode ? { code: options.errorCode } : {}) } }),
    isRetryable: false,
    ...(options.cause !== undefined ? { cause: options.cause } : {}),
  });
}

const CONTEXT_OVERFLOW_RE =
  /(?:prompt|input)\s+is\s+too\s+long|context[_\s-]?length[_\s-]?exceeded|context\s+window\s+exceeded|exceeds\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context\s+(?:length|window)|input\s+token\s+count.*exceeds|maximum\s+(?:prompt|context)\s+length|token\s+limit\s+exceeded|model_context_window_exceeded|too\s+many\s+tokens(?!\s*(?:per\s+day)?,\s*please\s+wait)/i;
const RATE_EXCLUSION_RE = /rate[_\s-]?limit|too\s+many\s+requests|throttling\s+error/i;

type ErrorMatch = { readonly statusCode: number; readonly errorCode: string; readonly retryAfter?: number };

function classifyUpstreamError(msg: string, retryAfter?: number): ErrorMatch {
  if (CONTEXT_OVERFLOW_RE.test(msg) && !RATE_EXCLUSION_RE.test(msg)) {
    return { statusCode: 400, errorCode: "context_length_exceeded" };
  }
  if (/\b413\b|payload\s+too\s+large|request\s+entity\s+too\s+large|request\s+(?:body\s+)?(?:is\s+)?too\s+large/i.test(msg)) {
    return { statusCode: 413, errorCode: "request_too_large" };
  }
  if (/content[_\s-]?policy|content[_\s-]?filter|prohibited_content|moderation_blocked|violating our usage policy|blocked by content filtering/i.test(msg)) {
    return { statusCode: 400, errorCode: "content_policy_violation" };
  }
  if (isGlobalBreakerError(msg) || /\b403\b|\bforbidden\b/i.test(msg)) {
    return { statusCode: 403, errorCode: "permission_denied", retryAfter: isTosDisabledError(msg) ? undefined : retryAfter };
  }
  if (/\b401\b|\bunauthenticated\b|\bunauthorized\b|invalid\s+api\s+key|api_key_invalid|authentication\s+(?:failed|error|required)|invalid\s+credentials|not\s+logged\s+in|login\s+required/i.test(msg)) {
    return { statusCode: 401, errorCode: "authentication_error" };
  }
  if (/\b429\b|RESOURCE_EXHAUSTED|too\s+many\s+requests|rate[_\s-]?limit|quota\s+(?:exceeded|exhausted|reached)|usage\s+limit\s+reached/i.test(msg)) {
    return { statusCode: 429, errorCode: classifyQuotaError(msg).kind === "burst" ? "rate_limit_exceeded" : "insufficient_quota", retryAfter };
  }
  if (/\b503\b|\b529\b|\bUNAVAILABLE\b|overloaded|at\s+capacity|service\s+unavailable|temporarily\s+unavailable/i.test(msg)) {
    return { statusCode: /\b529\b/.test(msg) ? 529 : 503, errorCode: "overloaded_error", retryAfter };
  }
  if (/\b504\b|\b408\b|DEADLINE_EXCEEDED|gateway\s+timeout|request\s+timed?\s*out/i.test(msg)) {
    return { statusCode: /\b408\b/.test(msg) ? 408 : 504, errorCode: "server_error" };
  }
  if (/\b400\b|\b404\b|INVALID_ARGUMENT|invalid[_\s-]?request|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i.test(msg)) {
    const notFound = /\b404\b|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i.test(msg);
    return { statusCode: notFound ? 404 : 400, errorCode: notFound ? "model_not_found" : "invalid_request_error" };
  }
  const status5xx = /\b(50[0-9])\b/.exec(msg);
  return { statusCode: status5xx ? Number(status5xx[1]) : 500, errorCode: "server_error" };
}

/** Converts a raw upstream/ACP error into a typed non-retryable `APICallError` with HTTP status classification. */
export function toUpstreamApiCallError(error: unknown): APICallError {
  if (APICallError.isInstance(error)) {
    if (error.isRetryable === false && typeof error.statusCode === "number" && error.statusCode >= 400) return error;
    return new APICallError({
      message: error.message,
      url: error.url || ACP_API_ERROR_URL,
      requestBodyValues: error.requestBodyValues ?? {},
      statusCode: typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500,
      responseHeaders: error.responseHeaders,
      responseBody: error.responseBody,
      isRetryable: false,
      cause: error,
      data: error.data,
    });
  }
  const message = error instanceof Error ? error.message : String(error ?? "Antigravity API error");
  const matched = classifyUpstreamError(message, parseQuotaRetrySeconds(message));
  return createAcpApiCallError({
    message,
    statusCode: matched.statusCode,
    errorCode: matched.errorCode,
    ...(matched.retryAfter !== undefined ? { retryAfterSeconds: matched.retryAfter } : {}),
    cause: error instanceof Error ? error : undefined,
  });
}

const STOP_REASONS: Record<string, UnifiedFinishReason> = {
  max_tokens: "length",
  refusal: "content-filter",
  error: "error",
};

/** Maps an ACP stopReason into an AI SDK v3 unified finish reason while preserving the raw string. */
export function mapAcpStopReason(raw?: string): { readonly unified: UnifiedFinishReason; readonly raw: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed ? { unified: STOP_REASONS[trimmed] ?? "stop", raw: trimmed } : { unified: "stop", raw: "end_turn" };
}

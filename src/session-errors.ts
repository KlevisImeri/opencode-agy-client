import { APICallError } from "@ai-sdk/provider";
import { scrubSecrets } from "./binary.js";
import {
  classifyQuotaError,
  isGlobalBreakerError,
  isTosDisabledError,
  parseQuotaRetrySeconds,
} from "./prompt-guard.js";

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
  const message = scrubSecrets(options.message).trim() || "Antigravity upstream API error";
  const retryAfterSec =
    typeof options.retryAfterSeconds === "number" && Number.isFinite(options.retryAfterSeconds) && options.retryAfterSeconds > 0
      ? Math.ceil(options.retryAfterSeconds)
      : undefined;
  const responseHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...(retryAfterSec !== undefined ? { "retry-after": String(retryAfterSec) } : {}),
  };
  const errorPayload: Record<string, unknown> = {
    message,
    ...(options.errorCode ? { code: options.errorCode } : {}),
  };
  return new APICallError({
    message,
    url: ACP_API_ERROR_URL,
    requestBodyValues: {},
    statusCode: options.statusCode,
    responseHeaders,
    responseBody: JSON.stringify({ error: errorPayload }),
    isRetryable: false,
    ...(options.cause !== undefined ? { cause: options.cause } : {}),
  });
}

const CONTEXT_OVERFLOW_ERROR_PATTERN =
  /(?:prompt|input)\s+is\s+too\s+long|context[_\s-]?length[_\s-]?exceeded|context\s+window\s+exceeded|exceeds\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context\s+(?:length|window)|input\s+token\s+count.*exceeds|maximum\s+(?:prompt|context)\s+length|token\s+limit\s+exceeded|model_context_window_exceeded|too\s+many\s+tokens(?!\s*(?:per\s+day)?,\s*please\s+wait)/i;
const PAYLOAD_TOO_LARGE_ERROR_PATTERN =
  /\b413\b|payload\s+too\s+large|request\s+entity\s+too\s+large|request\s+(?:body\s+)?(?:is\s+)?too\s+large/i;
const CONTENT_POLICY_ERROR_PATTERN =
  /content[_\s-]?policy|content[_\s-]?filter|prohibited_content|moderation_blocked|violating our usage policy|blocked by content filtering/i;
const AUTH_ERROR_PATTERN =
  /\b401\b|\bunauthenticated\b|\bunauthorized\b|invalid\s+api\s+key|api_key_invalid|authentication\s+(?:failed|error|required)|invalid\s+credentials|not\s+logged\s+in|login\s+required/i;
const QUOTA_OR_RATE_LIMIT_ERROR_PATTERN =
  /\b429\b|RESOURCE_EXHAUSTED|too\s+many\s+requests|rate[_\s-]?limit|quota\s+(?:exceeded|exhausted|reached)|usage\s+limit\s+reached/i;
const OVERLOADED_ERROR_PATTERN =
  /\b503\b|\b529\b|\bUNAVAILABLE\b|overloaded|at\s+capacity|service\s+unavailable|temporarily\s+unavailable/i;
const TIMEOUT_ERROR_PATTERN =
  /\b504\b|\b408\b|DEADLINE_EXCEEDED|gateway\s+timeout|request\s+timed?\s*out/i;
const INVALID_REQUEST_ERROR_PATTERN =
  /\b400\b|\b404\b|INVALID_ARGUMENT|invalid[_\s-]?request|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i;

/** Converts a raw upstream/ACP error into a typed non-retryable `APICallError` with HTTP status classification. */
export function toUpstreamApiCallError(error: unknown): APICallError {
  if (APICallError.isInstance(error)) {
    if (error.isRetryable === false && typeof error.statusCode === "number" && error.statusCode >= 400) {
      return error;
    }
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
  const rawMessage = error instanceof Error ? error.message : String(error ?? "Antigravity upstream API error");
  const cause = error instanceof Error ? error : undefined;
  const retryAfterSeconds = parseQuotaRetrySeconds(rawMessage);

  if (
    CONTEXT_OVERFLOW_ERROR_PATTERN.test(rawMessage) &&
    !/rate[_\s-]?limit|too\s+many\s+requests|throttling\s+error/i.test(rawMessage)
  ) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 400,
      errorCode: "context_length_exceeded",
      cause,
    });
  }
  if (PAYLOAD_TOO_LARGE_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 413,
      errorCode: "request_too_large",
      cause,
    });
  }
  if (CONTENT_POLICY_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 400,
      errorCode: "content_policy_violation",
      cause,
    });
  }
  if (isGlobalBreakerError(rawMessage) || /\b403\b|\bforbidden\b/i.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 403,
      errorCode: "permission_denied",
      ...(isTosDisabledError(rawMessage) ? {} : { retryAfterSeconds }),
      cause,
    });
  }
  if (AUTH_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 401,
      errorCode: "authentication_error",
      cause,
    });
  }
  if (QUOTA_OR_RATE_LIMIT_ERROR_PATTERN.test(rawMessage)) {
    const classification = classifyQuotaError(rawMessage);
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: 429,
      retryAfterSeconds,
      errorCode: classification.kind === "burst" ? "rate_limit_exceeded" : "insufficient_quota",
      cause,
    });
  }
  if (OVERLOADED_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: /\b529\b/.test(rawMessage) ? 529 : 503,
      retryAfterSeconds,
      errorCode: "overloaded_error",
      cause,
    });
  }
  if (TIMEOUT_ERROR_PATTERN.test(rawMessage)) {
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: /\b408\b/.test(rawMessage) ? 408 : 504,
      errorCode: "server_error",
      cause,
    });
  }
  if (INVALID_REQUEST_ERROR_PATTERN.test(rawMessage)) {
    const isNotFound = /\b404\b|model[_\s-]?not[_\s-]?found|unknown\s+model\s+key/i.test(rawMessage);
    return createAcpApiCallError({
      message: rawMessage,
      statusCode: isNotFound ? 404 : 400,
      errorCode: isNotFound ? "model_not_found" : "invalid_request_error",
      cause,
    });
  }
  const status5xx = /\b(50[0-9])\b/.exec(rawMessage);
  return createAcpApiCallError({
    message: rawMessage,
    statusCode: status5xx ? Number(status5xx[1]) : 500,
    errorCode: "server_error",
    cause,
  });
}

/** Maps an ACP stopReason into an AI SDK v3 unified finish reason while preserving the raw string. */
export function mapAcpStopReason(raw?: string): { readonly unified: UnifiedFinishReason; readonly raw: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return { unified: "stop", raw: "end_turn" };
  switch (trimmed) {
    case "end_turn":
    case "cancelled":
    case "max_turn_requests":
      return { unified: "stop", raw: trimmed };
    case "max_tokens":
      return { unified: "length", raw: trimmed };
    case "refusal":
      return { unified: "content-filter", raw: trimmed };
    case "error":
      return { unified: "error", raw: trimmed };
    default:
      return { unified: "stop", raw: trimmed };
  }
}

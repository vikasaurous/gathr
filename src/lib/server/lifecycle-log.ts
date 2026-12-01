import "@tanstack/react-start/server-only";

export type LifecycleLogLevel = "info" | "warn" | "error";

export type LifecycleFailureCategory =
  | "validation"
  | "conflict"
  | "not_uploaded"
  | "invalid_transition"
  | "batch_finalized"
  | "lease_expired"
  | "attempt_superseded"
  | "stream_aborted"
  | "storage_error"
  | "database_error"
  | "outbox_persistence_failed"
  | "live_reference_guard"
  | "configuration_missing"
  | "no_documents_available"
  | "unexpected_error";

export interface LifecycleLogFields {
  operation: string;
  outcome:
    | "started"
    | "succeeded"
    | "partial"
    | "rejected"
    | "retried"
    | "dead_lettered"
    | "failed"
    | "skipped";
  batchId?: string | null | undefined;
  documentId?: string | null | undefined;
  attemptId?: string | null | undefined;
  cleanupJobId?: string | null | undefined;
  workerId?: string | null | undefined;
  attemptCount?: number | undefined;
  maxAttempts?: number | undefined;
  reason?: string | undefined;
  failureCategory?: LifecycleFailureCategory | undefined;
  count?: number | undefined;
  detail?: string | undefined;
}

const SECRET_OR_KEY_PATTERN =
  /(gathr\/[0-9a-f-]+(?:\/[0-9a-f-]+){0,3}(?:\.pdf)?|postgres(?:ql)?:\/\/\S+|(?:bearer|basic)\s+\S+|aws4-hmac-sha256[^\r\n]*|(?:x-amz-[a-z0-9-]+|authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n,;]+|[?&]x-amz-[a-z0-9-]+=[^&\s]+|\bre_[A-Za-z0-9_]{8,}\b|%PDF-[^\r\n]*)/gi;

const SENSITIVE_ENV_KEYS = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "RESEND_API_KEY",
  "B2_APPLICATION_KEY_ID",
  "B2_APPLICATION_KEY",
] as const;

export function redactSensitiveText(raw: string): string {
  let out = raw.replace(SECRET_OR_KEY_PATTERN, "[redacted]");
  const globalEnv = (globalThis as { __env__?: Record<string, unknown> }).__env__;
  const procEnv =
    typeof process !== "undefined" && process.env
      ? (process.env as Record<string, unknown>)
      : undefined;
  for (const source of [globalEnv, procEnv]) {
    if (!source) continue;
    for (const key of SENSITIVE_ENV_KEYS) {
      const val = source[key];
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length >= 8 && out.includes(trimmed)) {
          out = out.split(trimmed).join("[redacted]");
        }
      }
    }
  }
  return out;
}

export function sanitizeDiagnosticDetail(raw: unknown, maxLen = 200): string | undefined {
  if (typeof raw !== "string") return undefined;
  const scrubbed = redactSensitiveText(raw).replace(/\s+/g, " ").trim();
  if (!scrubbed) return undefined;
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen)}…` : scrubbed;
}

export function sanitizeErrorForLog(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const prefix = typeof code === "string" && code ? `${error.name}(${code})` : error.name;
    const msg = sanitizeDiagnosticDetail(error.message, 300) ?? "no message";
    return `${prefix}: ${msg}`;
  }
  return sanitizeDiagnosticDetail(String(error), 300) ?? "unknown error";
}

/**
 * Emits structured lifecycle diagnostics without secrets, B2 keys, PDF contents,
 * or raw storage paths.
 */
export function logLifecycleEvent(level: LifecycleLogLevel, fields: LifecycleLogFields): void {
  const payload: Record<string, unknown> = {
    operation: fields.operation,
    outcome: fields.outcome,
  };
  if (fields.batchId) payload["batchId"] = fields.batchId;
  if (fields.documentId) payload["documentId"] = fields.documentId;
  if (fields.attemptId) payload["attemptId"] = fields.attemptId;
  if (fields.cleanupJobId) payload["cleanupJobId"] = fields.cleanupJobId;
  if (fields.workerId) payload["workerId"] = fields.workerId;
  if (fields.attemptCount !== undefined) payload["attemptCount"] = fields.attemptCount;
  if (fields.maxAttempts !== undefined) payload["maxAttempts"] = fields.maxAttempts;
  if (fields.reason) payload["reason"] = fields.reason;
  if (fields.failureCategory) payload["failureCategory"] = fields.failureCategory;
  if (fields.count !== undefined) payload["count"] = fields.count;
  const safeDetail = sanitizeDiagnosticDetail(fields.detail);
  if (safeDetail) payload["detail"] = safeDetail;

  if (level === "error") {
    console.error("[gathr:lifecycle]", payload);
  } else if (level === "warn") {
    console.warn("[gathr:lifecycle]", payload);
  } else {
    console.info("[gathr:lifecycle]", payload);
  }
}

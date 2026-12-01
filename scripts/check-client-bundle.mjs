#!/usr/bin/env node
/**
 * Phase 1 acceptance check 6: server-only authentication and data modules must
 * not appear in browser bundles.
 *
 * Usage: npm run build && npm run check:bundle
 *
 * Scans the built client assets for identifiers that only exist in server-only
 * code or for secret environment variable names used by the app itself.
 * (Better Auth's own client library mentions BETTER_AUTH_SECRET as a property
 * name in a shared env helper; that is not a leak, so it is not checked.)
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readLocalSecrets } from "./lib/local-secrets.mjs";

const CLIENT_DIR = process.argv[2] ?? ".output/public";
const FORBIDDEN = [
  "requireSession",
  "resolveSession",
  "getOrCreateWorkspace",
  "requireWorkspaceContext",
  "requireOwnedBatch",
  "requireOwnedDocument",
  "assertSameOrigin",
  "createBatchInWorkspace",
  "listWorkspaceBatches",
  "getWorkspaceBatchDetail",
  "finalizeBatchInWorkspace",
  "deleteBatchInWorkspace",
  "getB2StorageClient",
  "createB2StorageClient",
  "claimDocumentUploadAttempt",
  "heartbeatDocumentUploadAttempt",
  "commitDocumentUploadAttempt",
  "failDocumentUploadAttempt",
  "cancelDocumentUploadAttempt",
  "uploadDocumentStream",
  "streamOwnedDocumentContent",
  "getWorkspaceDocumentDetail",
  "deleteDocumentInWorkspace",
  "exportWorkspaceDocuments",
  "preparePdfDownloadStream",
  "listWorkspaceDocuments",
  "transitionDocumentReviewStatus",
  "ReviewStateConflictError",
  "reconcileStaleUploadAttempts",
  "processCleanupOutbox",
  "claimCleanupOutboxJobs",
  "recordOrphanStorageKey",
  "getCleanupOutboxMonitoring",
  "requeueDeadLetterCleanupJob",
  "runScheduledMaintenance",
  "logLifecycleEvent",
  "sanitizeDiagnosticDetail",
  "sanitizeErrorForLog",
  "redactSensitiveText",
  "getAuth",
  "resolveAuthRuntimeConfig",
  "resolveAppEnv",
  "sendOtpEmail",
  "fetchAdminOverview",
  "fetchAdminUsers",
  "getSql",
  "toSafeErrorResponse",
  "@neondatabase",
  "neonConfig",
  "kysely",
  "APP_ENV",
  "DATABASE_URL",
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
  "RESEND_TEST_MODE",
  "RESEND_TEST_RECIPIENT",
  "GOOGLE_CLIENT_SECRET",
  "ADMIN_EMAILS",
  "B2_S3_ENDPOINT",
  "B2_S3_REGION",
  "B2_BUCKET_NAME",
  "B2_APPLICATION_KEY_ID",
  "B2_APPLICATION_KEY",
  "auth.api.",
];

const SECRET_VALUE_PATTERNS = [
  { name: "PostgreSQL connection URI", regex: /postgres(?:ql)?:\/\/[^\s"'`<>]+/i },
  { name: "Resend API key", regex: /\bre_[A-Za-z0-9_]{20,}\b/ },
  { name: "AWS SigV4 credential", regex: /AWS4-HMAC-SHA256/ },
  { name: "PEM private key", regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const LOCAL_SECRET_KEYS = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "RESEND_API_KEY",
  "B2_APPLICATION_KEY_ID",
  "B2_APPLICATION_KEY",
  "B2_BUCKET_NAME",
  "B2_S3_ENDPOINT",
];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(js|mjs|css|html|map)$/.test(name)) yield full;
  }
}

if (!existsSync(CLIENT_DIR)) {
  console.error(`Client build output not found at ${CLIENT_DIR}. Run "npm run build" first.`);
  process.exit(2);
}

const localSecrets = readLocalSecrets(LOCAL_SECRET_KEYS);
const findings = [];
let scanned = 0;
for (const file of walk(CLIENT_DIR)) {
  scanned += 1;
  const text = readFileSync(file, "utf8");
  for (const needle of FORBIDDEN) {
    if (text.includes(needle)) findings.push(`${file}: contains "${needle}"`);
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.regex.test(text)) findings.push(`${file}: matches ${pattern.name}`);
  }
  for (const { key, val } of localSecrets) {
    if (text.includes(val)) findings.push(`${file}: embeds literal value of ${key}`);
  }
}

if (findings.length > 0) {
  console.error("Server-only identifiers found in the client bundle:\n" + findings.join("\n"));
  process.exit(1);
}
console.log(`OK: scanned ${scanned} client files; no server-only identifiers found.`);

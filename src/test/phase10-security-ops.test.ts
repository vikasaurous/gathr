// @vitest-environment node
/**
 * Phase 10 — Security & Production Operations verification:
 * - Environment boundary resolution (`local | test | staging | production`)
 * - Dynamic Cloudflare Worker runtime env resolution for Better Auth & Resend
 * - Secret/credential/key/PDF log redaction across `lifecycle-log` and `error-capture`
 * - Cleanup outbox monitoring (`processed`, `retried`, `failed`, `overdue`) + safe dead-letter requeue in PGlite
 * - Synthetic staging smoke runner validation & production-URL guard
 */
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LEDGER_TABLE_SQL,
  runMigrations,
  type MigrationDb,
} from "../../scripts/lib/migrate-core.mjs";
import {
  buildSyntheticSmokePdfBytes,
  runSyntheticStagingSmokeTest,
  validateSmokeTargetUrl,
} from "../../scripts/smoke-test-staging.mjs";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getSql: vi.fn(),
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validator: { parseAsync?: (val: unknown) => Promise<unknown> } | undefined;
    const builder = {
      inputValidator(v: { parseAsync?: (val: unknown) => Promise<unknown> }) {
        validator = v;
        return builder;
      },
      handler(fn: (ctx: { data: unknown }) => Promise<unknown>) {
        return async (opts?: { data?: unknown }) => {
          const data = validator?.parseAsync ? await validator.parseAsync(opts?.data) : opts?.data;
          return fn({ data });
        };
      },
    };
    return builder;
  },
}));
vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequestHeaders: vi.fn(() => new Headers()),
  setResponseHeader: vi.fn(),
}));
vi.mock("@/lib/server/auth-session", () => ({
  resolveSession: (...args: unknown[]) => mocks.getSession(...args),
}));
vi.mock("@/lib/server/sql", () => ({
  getSql: (...args: unknown[]) => mocks.getSql(...args),
}));

import { getAdminCleanupMonitoringFn, retryCleanupJobFn } from "@/lib/admin/functions";
import { getAuth, resolveAuthRuntimeConfig } from "@/lib/auth/server";
import { sendOtpEmail } from "@/lib/email/resend";
import { describeError } from "@/lib/error-capture";
import type { B2StorageClient } from "@/lib/server/b2-storage";
import { HttpError, resolveAppEnv, toSafeErrorResponse } from "@/lib/server/env";
import {
  getCleanupOutboxMonitoring,
  processCleanupOutbox,
  recordOrphanStorageKey,
  requeueDeadLetterCleanupJob,
} from "@/lib/server/lifecycle";
import { redactSensitiveText, sanitizeErrorForLog } from "@/lib/server/lifecycle-log";
import type { SqlClient } from "@/lib/server/sql";
import { handleGetWorkspace } from "@/routes/api.workspace";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations", import.meta.url));

function pgliteMigrationAdapter(pg: PGlite): MigrationDb {
  return {
    async ensureLog() {
      await pg.exec(LEDGER_TABLE_SQL);
    },
    async getApplied() {
      try {
        const { rows } = await pg.query<{ filename: string; checksum: string }>(
          "SELECT filename, checksum FROM migrations_log ORDER BY id",
        );
        return new Map(rows.map((r) => [r.filename, r.checksum]));
      } catch (error) {
        if ((error as { code?: string }).code === "42P01") return new Map();
        throw error;
      }
    },
    async applyMigration({ filename, checksum: sum, statements }) {
      await pg.transaction(async (tx) => {
        for (const statement of statements) await tx.query(statement);
        await tx.query("INSERT INTO migrations_log (filename, checksum) VALUES ($1, $2)", [
          filename,
          sum,
        ]);
      });
    },
  };
}

function makePgSqlClient(pg: PGlite): SqlClient {
  return {
    query: async (text, params = []) => {
      const result = await pg.query<Record<string, unknown>>(text, params);
      return result.rows;
    },
  };
}

describe("Phase 10: Environment isolation & runtime auth/email configuration", () => {
  const originalGlobalEnv = (globalThis as { __env__?: Record<string, unknown> }).__env__;

  afterEach(() => {
    const holder = globalThis as { __env__?: Record<string, unknown> };
    if (originalGlobalEnv === undefined) {
      delete holder.__env__;
    } else {
      holder.__env__ = originalGlobalEnv;
    }
    vi.restoreAllMocks();
  });

  it("rejects unknown APP_ENV and distinguishes local/test/staging/production", () => {
    expect(resolveAppEnv({ APP_ENV: "staging" })).toBe("staging");
    expect(resolveAppEnv({ APP_ENV: "PRODUCTION" })).toBe("production");
    expect(() => resolveAppEnv({ APP_ENV: "sandbox-typo" })).toThrow(/Invalid APP_ENV/);
  });

  it("excludes localhost and enforces HTTPS + 32-char secret in production", () => {
    const strongSecret = "0123456789abcdef0123456789abcdef";
    const prod = resolveAuthRuntimeConfig(
      {
        DATABASE_URL: "postgres://user:pass@ep-prod.neon.tech/gathr",
        BETTER_AUTH_SECRET: strongSecret,
        PRODUCTION_ORIGIN: "https://app.gathr.example.com",
      },
      "production",
    );
    expect(prod.baseURL).toBe("https://app.gathr.example.com");
    expect(prod.trustedOrigins).toEqual(["https://app.gathr.example.com"]);
    expect(prod.trustedOrigins).not.toContain("http://localhost:8080");

    expect(() =>
      resolveAuthRuntimeConfig(
        {
          DATABASE_URL: "postgres://user:pass@ep-prod.neon.tech/gathr",
          BETTER_AUTH_SECRET: "short-secret",
          PRODUCTION_ORIGIN: "https://app.gathr.example.com",
        },
        "production",
      ),
    ).toThrow(/minimum production length/);

    expect(() =>
      resolveAuthRuntimeConfig(
        {
          DATABASE_URL: "postgres://user:pass@ep-prod.neon.tech/gathr",
          BETTER_AUTH_SECRET: strongSecret,
          BETTER_AUTH_URL: "http://localhost:8080",
        },
        "production",
      ),
    ).toThrow(/non-localhost HTTPS URL/);

    expect(() =>
      resolveAuthRuntimeConfig(
        {
          DATABASE_URL: "postgres://user:pass@ep-staging.neon.tech/gathr",
          BETTER_AUTH_SECRET: strongSecret,
        },
        "staging",
      ),
    ).toThrow(/Staging authentication origin is not configured/);

    expect(() =>
      resolveAuthRuntimeConfig(
        {
          DATABASE_URL: "postgres://user:pass@ep-staging.neon.tech/gathr",
          BETTER_AUTH_SECRET: strongSecret,
          BETTER_AUTH_URL: "http://localhost:8080",
        },
        "staging",
      ),
    ).toThrow(/non-localhost HTTPS URL/);

    const staging = resolveAuthRuntimeConfig(
      {
        DATABASE_URL: "postgres://user:pass@ep-staging.neon.tech/gathr",
        BETTER_AUTH_SECRET: strongSecret,
        BETTER_AUTH_URL: "https://staging.gathr.example.com",
      },
      "staging",
    );
    expect(staging.baseURL).toBe("https://staging.gathr.example.com");
    expect(staging.trustedOrigins).toEqual(["https://staging.gathr.example.com"]);

    expect(() => getAuth(undefined, {})).toThrowError(
      expect.objectContaining({ status: 503, code: "DB_NOT_CONFIGURED" }),
    );
    expect(() => getAuth(undefined, { DATABASE_URL: "postgres://u:p@host/db" })).toThrowError(
      expect.objectContaining({ status: 503, code: "AUTH_NOT_CONFIGURED" }),
    );
  });

  it("reads Cloudflare request runtime env and executes single Better Auth queries over stateless Neon HTTP fetch", async () => {
    delete (globalThis as { __env__?: Record<string, unknown> }).__env__;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            command: "SELECT",
            rowCount: 0,
            rows: [],
            fields: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const cfReq = Object.assign(new Request("https://staging.gathr.example.com/api/auth/session"), {
      runtime: {
        cloudflare: {
          env: {
            APP_ENV: "staging",
            DATABASE_URL: "postgres://user:pass@ep-cf.neon.tech/gathr",
            BETTER_AUTH_SECRET: "0123456789abcdef0123456789abcdef",
            BETTER_AUTH_URL: "https://staging.gathr.example.com",
          },
        },
      },
    });

    const instance = getAuth(cfReq);
    const ctx = await instance.$context;
    const found = await ctx.adapter.findOne({
      model: "user",
      where: [{ field: "id", value: "missing-user" }],
    });

    expect(found).toBeNull();
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    const [fetchUrl, fetchInit] = fetchSpy.mock.calls[0]!;
    expect(String(fetchUrl)).toMatch(/\/sql$/);
    expect(
      (fetchInit?.headers as Record<string, string> | undefined)?.["Neon-Connection-String"],
    ).toContain("ep-cf.neon.tech");
  });

  it("forwards explicit runtime env directly to sendOtpEmail even without global env", async () => {
    delete (globalThis as { __env__?: Record<string, unknown> }).__env__;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "email_direct_env" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const res = await sendOtpEmail(
      { to: "owner@example.com", otp: "654321", type: "email-verification" },
      {
        APP_ENV: "production",
        RESEND_API_KEY: "re_prod_direct_env_key_123456",
        RESEND_FROM_EMAIL: "GATHR <auth@gathr.example.com>",
      },
    );
    expect(res.id).toBe("email_direct_env");
    expect(res.isTestMode).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("resolves Resend config from Cloudflare globalThis.__env__ and enforces production vs staging rules", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "email_1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    (globalThis as { __env__?: Record<string, unknown> }).__env__ = {
      APP_ENV: "staging",
      RESEND_API_KEY: "re_staging_mock_key_1234567890",
      RESEND_FROM_EMAIL: "GATHR Staging <onboarding@resend.dev>",
      RESEND_TEST_MODE: "true",
      RESEND_TEST_RECIPIENT: "qa-inbox@example.com",
    };

    const stagingRes = await sendOtpEmail({
      to: "tester@example.com",
      otp: "123456",
      type: "email-verification",
    });
    expect(stagingRes.isTestMode).toBe(true);
    expect(stagingRes.deliveredTo).toBe("qa-inbox@example.com");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    (globalThis as { __env__?: Record<string, unknown> }).__env__ = {
      APP_ENV: "production",
      RESEND_API_KEY: "re_prod_mock_key_1234567890",
      RESEND_FROM_EMAIL: "GATHR <auth@gathr.example.com>",
      RESEND_TEST_MODE: "true",
      RESEND_TEST_RECIPIENT: "qa-inbox@example.com",
    };
    await expect(
      sendOtpEmail({ to: "user@example.com", otp: "123456", type: "email-verification" }),
    ).rejects.toThrow(/RESEND_TEST_MODE cannot be enabled in production/);
  });
});

describe("Phase 10: Log & error redaction", () => {
  const originalGlobalEnv = (globalThis as { __env__?: Record<string, unknown> }).__env__;

  afterEach(() => {
    const holder = globalThis as { __env__?: Record<string, unknown> };
    if (originalGlobalEnv === undefined) {
      delete holder.__env__;
    } else {
      holder.__env__ = originalGlobalEnv;
    }
    vi.restoreAllMocks();
  });

  it("redacts DB URIs, Resend keys, cookies, S3 signatures, storage keys, PDF bytes, and configured secrets", () => {
    const secretVal = "b2-super-secret-key-value-999";
    (globalThis as { __env__?: Record<string, unknown> }).__env__ = {
      B2_APPLICATION_KEY: secretVal,
    };

    const dirty = [
      "postgres://user:secretpass@ep-main.neon.tech/neondb?sslmode=require",
      "Authorization: Bearer tok_abc123",
      "Cookie: better-auth.session_token=secret-session-cookie",
      "key=gathr/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.pdf",
      "re_liveSecretKeyValue123456",
      "%PDF-1.7 binary",
      secretVal,
    ].join(" | ");

    const scrubbed = redactSensitiveText(dirty);
    expect(scrubbed).not.toContain("secretpass");
    expect(scrubbed).not.toContain("tok_abc123");
    expect(scrubbed).not.toContain("secret-session-cookie");
    expect(scrubbed).not.toContain("gathr/");
    expect(scrubbed).not.toContain("re_liveSecretKeyValue123456");
    expect(scrubbed).not.toContain("%PDF-");
    expect(scrubbed).not.toContain(secretVal);

    const err = new Error(`DB crash: ${dirty}`);
    expect(describeError(err)).not.toContain("secretpass");
    expect(sanitizeErrorForLog(err)).not.toContain("secretpass");
  });

  it("route handlers never leak raw secrets to logs or HTTP responses", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.getSql.mockReturnValue({
      query: vi.fn(),
    });
    mocks.getSession.mockRejectedValue(
      new Error("connect failed postgres://admin:topsecret@neon.example/db"),
    );

    const res = await handleGetWorkspace(new Request("https://app.test/api/workspace"));
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).not.toContain("topsecret");
    expect(body).not.toContain("neon.example");

    const logged = JSON.stringify(errSpy.mock.calls);
    expect(logged).not.toContain("topsecret");

    errSpy.mockClear();
    const configRes = toSafeErrorResponse(
      new HttpError(
        500,
        "Staging authentication origin must be a non-localhost HTTPS URL.",
        "AUTH_CONFIG_INVALID",
      ),
      "[api/auth]",
    );
    expect(configRes.status).toBe(500);
    expect(await configRes.json()).toEqual({ error: "An unexpected server error occurred." });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errSpy.mock.calls)).toContain("AUTH_CONFIG_INVALID");
  });
});

describe("Phase 10: Cleanup outbox monitoring & dead-letter recovery", () => {
  let pg: PGlite;
  let sql: SqlClient;

  beforeAll(async () => {
    pg = new PGlite();
    await runMigrations({
      dir: MIGRATIONS_DIR,
      db: pgliteMigrationAdapter(pg),
      mode: "apply",
    });
    sql = makePgSqlClient(pg);
  });

  afterAll(async () => {
    await pg.close();
  });

  beforeEach(async () => {
    await pg.query("DELETE FROM storage_cleanup_outbox");
  });

  it("counts processed, retried, failed, and overdue jobs without exposing storage keys, and requeues dead-letter jobs", async () => {
    const keyBase =
      "gathr/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333";
    const keyProcessed = `${keyBase}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1.pdf`;
    const keyRetriedOverdue = `${keyBase}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2.pdf`;
    const keyStuckProcessing = `${keyBase}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3.pdf`;
    const keyDeadLetter = `${keyBase}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4.pdf`;

    for (const k of [keyProcessed, keyRetriedOverdue, keyStuckProcessing, keyDeadLetter]) {
      await recordOrphanStorageKey(sql, {
        storageKey: k,
        bucketName: "gathr-staging-bucket",
        reason: "orphaned_attempt",
      });
    }

    await pg.query(
      `UPDATE storage_cleanup_outbox SET status = 'completed', processed_at = now() WHERE storage_key = $1`,
      [keyProcessed],
    );
    await pg.query(
      `UPDATE storage_cleanup_outbox
         SET status = 'pending',
             attempt_count = 2,
             scheduled_at = now() - interval '15 minutes',
             last_error = 'Transient 503 for ' || $2
       WHERE storage_key = $1`,
      [keyRetriedOverdue, keyRetriedOverdue],
    );
    await pg.query(
      `UPDATE storage_cleanup_outbox
         SET status = 'processing',
             worker_id = 'crashed-worker',
             locked_until = now() - interval '2 minutes'
       WHERE storage_key = $1`,
      [keyStuckProcessing],
    );
    const deadRows = await pg.query<{ id: string }>(
      `UPDATE storage_cleanup_outbox
         SET status = 'dead_letter',
             attempt_count = 5,
             processed_at = now(),
             last_error = 'AccessDenied postgres://u:pw@host/db'
       WHERE storage_key = $1
       RETURNING id`,
      [keyDeadLetter],
    );
    const deadJobId = deadRows.rows[0]!.id;

    const monitoring = await getCleanupOutboxMonitoring(sql, { overdueGraceSeconds: 300 });
    expect(monitoring.processedCount).toBe(1);
    expect(monitoring.retriedCount).toBe(1);
    expect(monitoring.failedCount).toBe(1);
    expect(monitoring.overdueCount).toBe(2);
    expect(monitoring.pendingCount).toBe(1);
    expect(monitoring.processingCount).toBe(1);
    expect(monitoring.attentionJobs).toHaveLength(3);

    const serialized = JSON.stringify(monitoring);
    expect(serialized).not.toContain("gathr/");
    expect(serialized).not.toContain("gathr-staging-bucket");
    expect(serialized).not.toContain("pw@host");

    // Requeue dead-letter job -> back to pending, reject invalid/non-dead-letter
    await expect(requeueDeadLetterCleanupJob(sql, "not-a-uuid")).rejects.toMatchObject({
      status: 400,
    });
    const requeued = await requeueDeadLetterCleanupJob(sql, deadJobId);
    expect(requeued).toEqual({ id: deadJobId, status: "pending", reason: "orphaned_attempt" });

    await expect(requeueDeadLetterCleanupJob(sql, deadJobId)).rejects.toMatchObject({
      status: 409,
      code: "CLEANUP_JOB_NOT_DEAD_LETTER",
    });

    // Simulate worker recovery clearing overdue + requeued jobs
    const deletedKeys: string[] = [];
    const fakeB2: Pick<B2StorageClient, "bucketName" | "deleteObject"> = {
      bucketName: "gathr-staging-bucket",
      deleteObject: async ({ key }) => {
        deletedKeys.push(key);
        return { deleted: true };
      },
    };
    const processed = await processCleanupOutbox(sql, fakeB2, { leaseSeconds: 60 });
    expect(processed.completed).toBe(3);
    expect(deletedKeys.sort()).toEqual(
      [keyRetriedOverdue, keyStuckProcessing, keyDeadLetter].sort(),
    );

    const afterRecovery = await getCleanupOutboxMonitoring(sql);
    expect(afterRecovery.processedCount).toBe(4);
    expect(afterRecovery.failedCount).toBe(0);
    expect(afterRecovery.overdueCount).toBe(0);
  });

  it("enforces admin authorization and UUID validation in getAdminCleanupMonitoringFn & retryCleanupJobFn", async () => {
    const originalGlobalEnv = (globalThis as { __env__?: Record<string, unknown> }).__env__;
    try {
      (globalThis as { __env__?: Record<string, unknown> }).__env__ = {
        ADMIN_EMAILS: "owner@gathr.example.com",
      };
      mocks.getSql.mockReturnValue(sql);

      mocks.getSession.mockResolvedValue({
        user: { id: "user-non-admin", email: "user@gathr.example.com", emailVerified: true },
        session: {
          id: "sess-1",
          userId: "user-non-admin",
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await expect(getAdminCleanupMonitoringFn()).rejects.toMatchObject({ status: 404 });
      await expect(
        retryCleanupJobFn({ data: { jobId: "11111111-1111-4111-8111-111111111111" } }),
      ).rejects.toMatchObject({ status: 404 });

      mocks.getSession.mockResolvedValue({
        user: { id: "admin-1", email: "owner@gathr.example.com", emailVerified: true },
        session: { id: "sess-2", userId: "admin-1", expiresAt: new Date(Date.now() + 60_000) },
      });

      const key =
        "gathr/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444.pdf";
      await recordOrphanStorageKey(sql, {
        storageKey: key,
        bucketName: "gathr-staging-bucket",
        reason: "upload_failed",
      });
      const deadRows = await pg.query<{ id: string }>(
        `UPDATE storage_cleanup_outbox SET status = 'dead_letter', attempt_count = 5 WHERE storage_key = $1 RETURNING id`,
        [key],
      );
      const deadJobId = deadRows.rows[0]!.id;

      await expect(retryCleanupJobFn({ data: { jobId: "not-a-uuid" } })).rejects.toThrow();

      const before = await getAdminCleanupMonitoringFn();
      expect(before.failedCount).toBe(1);
      expect(before.attentionJobs[0]?.id).toBe(deadJobId);

      const retried = await retryCleanupJobFn({ data: { jobId: deadJobId } });
      expect(retried).toEqual({ id: deadJobId, status: "pending", reason: "upload_failed" });

      const after = await getAdminCleanupMonitoringFn();
      expect(after.failedCount).toBe(0);
      expect(after.pendingCount).toBe(1);
    } finally {
      const holder = globalThis as { __env__?: Record<string, unknown> };
      if (originalGlobalEnv === undefined) delete holder.__env__;
      else holder.__env__ = originalGlobalEnv;
      vi.restoreAllMocks();
    }
  });
});

describe("Phase 10: Staging synthetic smoke script guards", () => {
  it("refuses PRODUCTION_ORIGIN (including malformed values) and builds valid synthetic PDFs", () => {
    expect(() =>
      validateSmokeTargetUrl("https://app.gathr.example.com", "https://app.gathr.example.com"),
    ).toThrow(/Refusing to run synthetic mutation smoke test against PRODUCTION_ORIGIN/);

    expect(() =>
      validateSmokeTargetUrl("https://app.gathr.example.com", "app.gathr.example.com"),
    ).toThrow(/Invalid PRODUCTION_ORIGIN configuration/);

    expect(
      validateSmokeTargetUrl("https://staging.gathr.example.com", "https://app.gathr.example.com"),
    ).toBe("https://staging.gathr.example.com");

    const pdfBytes = buildSyntheticSmokePdfBytes("smoke-check");
    expect(new TextDecoder().decode(pdfBytes.slice(0, 8))).toBe("%PDF-1.4");
  });

  it("verifies full authenticated flow including canonical review payload fields and batch cleanup", async () => {
    const batchId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const docId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const pdf = buildSyntheticSmokePdfBytes("auth-flow");
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    const res = await runSyntheticStagingSmokeTest({
      url: "https://staging.gathr.example.com",
      productionOrigin: "https://app.gathr.example.com",
      cookie: "better-auth.session_token=synthetic-cookie",
      tag: "auth-flow",
      fetchFn: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        const bodyText = typeof init?.body === "string" ? init.body : undefined;
        calls.push({
          method,
          path: url.pathname,
          body: bodyText ? JSON.parse(bodyText) : undefined,
        });

        if (
          url.pathname === "/api/workspace" ||
          (url.pathname === "/api/batches" && method === "GET") ||
          url.pathname === "/api/documents"
        ) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
          });
        }
        if (
          ["/api/maintenance", "/api/reconcile", "/api/cleanup", "/api/outbox"].includes(
            url.pathname,
          )
        ) {
          return new Response("Not found", { status: 404 });
        }
        if (url.pathname === "/api/batches" && method === "POST") {
          return new Response(
            JSON.stringify({ batch: { id: batchId }, documents: [{ id: docId }] }),
            {
              status: 201,
            },
          );
        }
        if (url.pathname === `/api/documents/${docId}/upload` && method === "PUT") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.pathname === `/api/batches/${batchId}/finalize` && method === "POST") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.pathname === `/api/documents/${docId}/content` && method === "GET") {
          return new Response(pdf as unknown as BodyInit, {
            status: 200,
            headers: { "Content-Type": "application/pdf", "Cache-Control": "private, no-store" },
          });
        }
        if (url.pathname === `/api/documents/${docId}/review` && method === "POST") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.pathname === "/api/exports" && method === "POST") {
          return new Response("Document ID,Filename\n1,synthetic-smoke-invoice.pdf\n", {
            status: 200,
          });
        }
        if (url.pathname === `/api/batches/${batchId}` && method === "DELETE") {
          return new Response(JSON.stringify({ deleted: true }), { status: 200 });
        }
        throw new Error(`Unexpected smoke request: ${method} ${url.pathname}`);
      },
    });

    expect(res.authenticatedFlowExecuted).toBe(true);
    const reviewCall = calls.find((c) => c.path === `/api/documents/${docId}/review`);
    expect(reviewCall?.body).toEqual({ reviewStatus: "verified", expectedReviewVersion: 0 });
    expect(calls.some((c) => c.method === "DELETE" && c.path === `/api/batches/${batchId}`)).toBe(
      true,
    );
  });

  it("verifies public fail-closed checks via custom fetchFn", async () => {
    const res = await runSyntheticStagingSmokeTest({
      url: "https://staging.gathr.example.com",
      productionOrigin: "https://app.gathr.example.com",
      fetchFn: async (input: RequestInfo | URL) => {
        const url = String(input);
        if (
          url.endsWith("/api/maintenance") ||
          url.endsWith("/api/reconcile") ||
          url.endsWith("/api/cleanup") ||
          url.endsWith("/api/outbox")
        ) {
          return new Response("Not found", { status: 404 });
        }
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
          status: 401,
          headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      },
    });
    expect(res.authenticatedFlowExecuted).toBe(false);
  });
});

/**
 * Phase 9 shared synthetic invoice fixtures, controllable clock/lease helpers,
 * fault-injecting in-memory Backblaze B2 client, migrated PGlite database setup,
 * and connected browser-to-route-handler transport bridge.
 *
 * SECURITY / PRIVACY CONSTRAINT:
 * All documents generated here are strictly synthetic test fixtures. Never use
 * real customer invoices or live credentials in automated test harnesses.
 */
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  LEDGER_TABLE_SQL,
  runMigrations,
  type MigrationDb,
} from "../../../scripts/lib/migrate-core.mjs";
import { verifySchema } from "../../../scripts/lib/schema-expectations.mjs";
import type { ClientSession } from "@/lib/auth/functions";
import {
  B2ObjectNotFoundError,
  B2StorageError,
  type B2GetObjectResult,
  type B2PutObjectInput,
  type B2StorageClient,
} from "@/lib/server/b2-storage";
import type { SqlClient } from "@/lib/server/sql";

export const TEST_ORIGIN = "https://gathr.example.test";
export const TEST_BUCKET_NAME = "gathr-phase9-local-test-bucket";
export const MIGRATIONS_DIR = resolve(process.cwd(), "migrations");

export interface TestWorkspaceActor {
  user: {
    id: string;
    name: string;
    email: string;
    emailVerified: boolean;
    image: null;
  };
  session: {
    id: string;
    userId: string;
    expiresAt: Date;
  };
}

export const TEST_ACTOR_A: TestWorkspaceActor = {
  user: {
    id: "phase9-user-a",
    name: "Asha Rao",
    email: "asha.phase9@example.test",
    emailVerified: true,
    image: null,
  },
  session: {
    id: "phase9-session-a",
    userId: "phase9-user-a",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
  },
};

export const TEST_ACTOR_B: TestWorkspaceActor = {
  user: {
    id: "phase9-user-b",
    name: "Vikram Nair",
    email: "vikram.phase9@example.test",
    emailVerified: true,
    image: null,
  },
  session: {
    id: "phase9-session-b",
    userId: "phase9-user-b",
    expiresAt: new Date("2030-01-01T00:00:00.000Z"),
  },
};

export function toClientSessionActor(actor: TestWorkspaceActor): ClientSession {
  return {
    user: { ...actor.user },
    session: { ...actor.session },
  };
}

export interface SyntheticInvoiceSpec {
  filename: string;
  invoiceTag: string;
  vendorLabel?: string | undefined;
  amountLabel?: string | undefined;
  extraPaddingBytes?: number | undefined;
}

/**
 * Builds deterministic synthetic `%PDF-1.7` bytes containing zero real client data.
 */
export function buildSyntheticInvoicePdfBytes(spec: {
  invoiceTag: string;
  vendorLabel?: string | undefined;
  amountLabel?: string | undefined;
  extraPaddingBytes?: number | undefined;
}): Uint8Array {
  const vendor = spec.vendorLabel ?? "Synthetic Test Vendor";
  const amount = spec.amountLabel ?? "INR 1000.00";
  const pad =
    spec.extraPaddingBytes && spec.extraPaddingBytes > 0
      ? `% padding:${"0".repeat(spec.extraPaddingBytes)}\n`
      : "";
  const body =
    `%PDF-1.7\n` +
    `% GATHR Synthetic Test Fixture (${spec.invoiceTag})\n` +
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
    `2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n` +
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n` +
    `4 0 obj\n<< /Length 44 >>\nstream\nBT (${spec.invoiceTag} | ${vendor} | ${amount}) Tj ET\nendstream\nendobj\n` +
    pad +
    `trailer\n<< /Root 1 0 R >>\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

/**
 * Builds a browser `File` wrapper around deterministic synthetic PDF bytes.
 */
export function buildSyntheticInvoiceFile(spec: SyntheticInvoiceSpec): File {
  const bytes = buildSyntheticInvoicePdfBytes(spec);
  return new File([bytes as unknown as BlobPart], spec.filename, {
    type: "application/pdf",
    lastModified: 1_764_300_000_000,
  });
}

export interface SyntheticBatchFixture {
  batchName: string;
  items: Array<{
    spec: SyntheticInvoiceSpec;
    bytes: Uint8Array;
    file: File;
  }>;
}

export function createSingleDocSyntheticFixture(): SyntheticBatchFixture {
  const spec: SyntheticInvoiceSpec = {
    filename: "synthetic-invoice-single-001.pdf",
    invoiceTag: "SYN-2026-001",
    vendorLabel: "Northwind Test Paper Co",
    amountLabel: "INR 4200.00",
  };
  const bytes = buildSyntheticInvoicePdfBytes(spec);
  return {
    batchName: "Synthetic Single Invoice Batch",
    items: [{ spec, bytes, file: buildSyntheticInvoiceFile(spec) }],
  };
}

export function createMultiDocSyntheticFixture(): SyntheticBatchFixture {
  const specs: SyntheticInvoiceSpec[] = [
    {
      filename: "synthetic-invoice-alpha-01.pdf",
      invoiceTag: "SYN-2026-101",
      vendorLabel: "Alpha Test Logistics",
      amountLabel: "INR 1850.00",
      extraPaddingBytes: 120,
    },
    {
      filename: "synthetic-invoice-beta-02.pdf",
      invoiceTag: "SYN-2026-102",
      vendorLabel: "Beta Test Supplies",
      amountLabel: "INR 2950.00",
      extraPaddingBytes: 240,
    },
    {
      filename: "synthetic-invoice-gamma-03.pdf",
      invoiceTag: "SYN-2026-103",
      vendorLabel: "Gamma Test Services",
      amountLabel: "INR 5100.00",
      extraPaddingBytes: 360,
    },
  ];
  return {
    batchName: "Synthetic Multi Invoice Batch",
    items: specs.map((spec) => ({
      spec,
      bytes: buildSyntheticInvoicePdfBytes(spec),
      file: buildSyntheticInvoiceFile(spec),
    })),
  };
}

export function pgliteMigrationAdapter(pg: PGlite): MigrationDb {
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

export async function createMigratedPglite(): Promise<{ pg: PGlite; sql: SqlClient }> {
  const pg = new PGlite();
  const migrationResult = await runMigrations({
    db: pgliteMigrationAdapter(pg),
    dir: MIGRATIONS_DIR,
    mode: "apply",
  });
  if (!migrationResult.ok) {
    throw new Error(`Migrations failed: ${migrationResult.problems.join("; ")}`);
  }
  const schemaCheck = await verifySchema(async (text: string) => {
    const res = await pg.query<Record<string, unknown>>(text);
    return res.rows;
  });
  if (!schemaCheck.ok) {
    throw new Error(`Schema verification failed: ${schemaCheck.problems.join("; ")}`);
  }
  const sql: SqlClient = {
    query: async (text, params = []) => {
      const result = await pg.query<Record<string, unknown>>(text, params);
      return result.rows;
    },
  };
  return { pg, sql };
}

export async function seedTestUsers(pg: PGlite): Promise<void> {
  for (const actor of [TEST_ACTOR_A, TEST_ACTOR_B]) {
    await pg.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified")
       VALUES ($1, $2, $3, $4)
       ON CONFLICT ("id") DO NOTHING`,
      [actor.user.id, actor.user.name, actor.user.email, actor.user.emailVerified],
    );
  }
}

export async function resetWorkspaceTables(pg: PGlite): Promise<void> {
  await pg.exec(
    `DELETE FROM "storage_cleanup_outbox";
     DELETE FROM "document_review_events";
     DELETE FROM "documents";
     DELETE FROM "batches";
     DELETE FROM "workspaces";`,
  );
}

/**
 * Deterministic lease/schedule manipulation helpers so tests never depend on wall-clock sleeps.
 */
export async function expireDocumentUploadLease(
  pg: PGlite,
  documentId: string,
  secondsPast = 120,
): Promise<void> {
  await pg.query(
    `UPDATE "documents"
     SET "lease_expires_at" = clock_timestamp() - ($2::integer * interval '1 second')
     WHERE "id" = $1::uuid`,
    [documentId, secondsPast],
  );
}

export async function makeCleanupJobsDueNow(pg: PGlite): Promise<void> {
  await pg.exec(
    `UPDATE "storage_cleanup_outbox"
     SET "scheduled_at" = clock_timestamp() - interval '1 second'
     WHERE "status" = 'pending'`,
  );
}

export async function expireCleanupProcessingLeases(pg: PGlite, secondsPast = 60): Promise<void> {
  await pg.query(
    `UPDATE "storage_cleanup_outbox"
     SET "locked_until" = clock_timestamp() - ($1::integer * interval '1 second')
     WHERE "status" = 'processing'`,
    [secondsPast],
  );
}

export interface ProgrammableB2Client extends B2StorageClient {
  objects: Map<string, Uint8Array>;
  putCalls: Array<{ key: string; contentLength: number }>;
  getCalls: Array<{ key: string }>;
  deleteCalls: Array<{ key: string }>;
  setPutFault(
    handler: ((input: B2PutObjectInput & { bytes: Uint8Array }) => Promise<void> | void) | null,
  ): void;
  setGetFault(
    handler: ((key: string) => Promise<B2GetObjectResult | null> | B2GetObjectResult | null) | null,
  ): void;
  setDeleteFault(handler: ((key: string) => Promise<void> | void) | null): void;
  resetFaults(): void;
}

export function createProgrammableB2(bucketName = TEST_BUCKET_NAME): ProgrammableB2Client {
  const objects = new Map<string, Uint8Array>();
  const putCalls: Array<{ key: string; contentLength: number }> = [];
  const getCalls: Array<{ key: string }> = [];
  const deleteCalls: Array<{ key: string }> = [];

  let putFault: ((input: B2PutObjectInput & { bytes: Uint8Array }) => Promise<void> | void) | null =
    null;
  let getFault:
    ((key: string) => Promise<B2GetObjectResult | null> | B2GetObjectResult | null) | null = null;
  let deleteFault: ((key: string) => Promise<void> | void) | null = null;

  async function readAllBytes(
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        if (signal?.aborted) {
          await reader.cancel(signal.reason).catch(() => {});
          throw signal.reason ?? new DOMException("Aborted", "AbortError");
        }
        const readResult = await new Promise<ReadableStreamReadResult<Uint8Array>>(
          (resolve, reject) => {
            const onAbort = () => {
              reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            reader.read().then(
              (res) => {
                signal?.removeEventListener("abort", onAbort);
                resolve(res);
              },
              (err) => {
                signal?.removeEventListener("abort", onAbort);
                reject(err);
              },
            );
          },
        );
        if (readResult.done) break;
        if (readResult.value && readResult.value.byteLength > 0) {
          chunks.push(readResult.value);
          total += readResult.value.byteLength;
        }
      }
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return combined;
  }

  return {
    bucketName,
    objects,
    putCalls,
    getCalls,
    deleteCalls,

    setPutFault(handler) {
      putFault = handler;
    },
    setGetFault(handler) {
      getFault = handler;
    },
    setDeleteFault(handler) {
      deleteFault = handler;
    },
    resetFaults() {
      putFault = null;
      getFault = null;
      deleteFault = null;
    },

    async putObject(input) {
      putCalls.push({ key: input.key, contentLength: input.contentLength });
      const bytes = await readAllBytes(input.body, input.signal);
      if (putFault) {
        await putFault({ ...input, bytes });
      }
      objects.set(input.key, bytes);
      return { etag: `"etag-${input.key}"` };
    },

    async getObject({ key, signal }) {
      getCalls.push({ key });
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      if (getFault) {
        const override = await getFault(key);
        if (override) return override;
      }
      const bytes = objects.get(key);
      if (!bytes) {
        throw new B2ObjectNotFoundError(`Missing B2 object: ${key}`);
      }
      return {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        contentLength: bytes.byteLength,
        contentType: "application/pdf",
        etag: `"etag-${key}"`,
      };
    },

    async deleteObject({ key, signal }) {
      deleteCalls.push({ key });
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      if (deleteFault) {
        await deleteFault(key);
      }
      const existed = objects.delete(key);
      return { deleted: existed };
    },
  };
}

/**
 * Helper to create an explicitly Retryable or Permanent B2StorageError for failure injection.
 */
export function makeB2Error(status: number, s3Code: string, retryable?: boolean): B2StorageError {
  return new B2StorageError(status, `Injected B2 error (${status} ${s3Code})`, s3Code, retryable);
}

/**
 * Reads a File/Blob reliably in both Node and jsdom@20 environments.
 */
export async function readFileOrBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    const buf = await blob.arrayBuffer();
    return new Uint8Array(buf);
  }
  if (typeof FileReader !== "undefined") {
    const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(reader.result);
        } else {
          reject(new Error("Expected ArrayBuffer from FileReader."));
        }
      };
      reader.onerror = () => reject(reader.error ?? new Error("FileReader failed."));
      reader.readAsArrayBuffer(blob);
    });
    return new Uint8Array(buf);
  }
  return new Uint8Array(await new Response(blob).arrayBuffer());
}

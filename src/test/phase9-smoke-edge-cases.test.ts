// @vitest-environment node
/**
 * Phase 9 — Rigorous Server, Concurrency, Security & Nitro Worker Smoke Suite.
 *
 * Stresses cross-phase backend seams under adversarial inputs, timing races,
 * boundary limits (25 files/batch, bounded export failure headers, LIKE escapes),
 * multi-worker cleanup contention, and compiled Cloudflare Worker dispatch.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import JSZip from "jszip";
import * as XLSX from "xlsx";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { B2StorageClient } from "@/lib/server/b2-storage";
import type { SqlClient } from "@/lib/server/sql";
import {
  buildSyntheticInvoicePdfBytes,
  createMigratedPglite,
  createProgrammableB2,
  expireDocumentUploadLease,
  makeB2Error,
  makeCleanupJobsDueNow,
  resetWorkspaceTables,
  seedTestUsers,
  TEST_ACTOR_A,
  TEST_ACTOR_B,
  TEST_BUCKET_NAME,
  TEST_ORIGIN,
  type ProgrammableB2Client,
  type TestWorkspaceActor,
} from "./helpers/phase9-e2e-harness";

const mocks = vi.hoisted(() => ({
  actor: null as TestWorkspaceActor | null,
  sql: null as SqlClient | null,
  b2: null as B2StorageClient | null,
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequestHeaders: vi.fn(() => new Headers()),
  setResponseHeader: vi.fn(),
}));
vi.mock("@neondatabase/serverless", () => ({
  neon: vi.fn(),
  Pool: vi.fn(),
  neonConfig: {},
}));
vi.mock("@/lib/auth/server", () => ({
  auth: {
    handler: vi.fn(),
    api: {
      getSession: vi.fn(async () => mocks.actor),
      listUserAccounts: vi.fn(async () => []),
    },
  },
}));
vi.mock("@/lib/server/sql", () => ({
  getSql: () => {
    if (!mocks.sql) throw new Error("Smoke test SQL not initialized");
    return mocks.sql;
  },
}));
vi.mock("@/lib/server/b2-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/b2-storage")>();
  return {
    ...actual,
    getB2StorageClient: () => {
      if (!mocks.b2) throw new Error("Smoke test B2 not initialized");
      return mocks.b2;
    },
  };
});

import { MAX_FILES_PER_BATCH } from "@/lib/gathr/ingestion-types";
import { processCleanupOutbox } from "@/lib/server/lifecycle";
import { runScheduledMaintenance } from "@/lib/server/maintenance";
import { handleGetBatches, handlePostBatches } from "@/routes/api.batches";
import { handleDeleteBatch, handleGetBatchDetail } from "@/routes/api.batches.$id";
import { handleFinalizeBatch } from "@/routes/api.batches.$id.finalize";
import { handleListDocuments } from "@/routes/api.documents";
import { handleDeleteDocument, handleGetDocumentDetail } from "@/routes/api.documents.$id";
import { handleCancelDocumentUpload } from "@/routes/api.documents.$id.cancel";
import { handleGetDocumentContent } from "@/routes/api.documents.$id.content";
import { handleHeartbeatDocumentUpload } from "@/routes/api.documents.$id.heartbeat";
import { handleReviewDocument } from "@/routes/api.documents.$id.review";
import { handleUploadDocument } from "@/routes/api.documents.$id.upload";
import { handlePostExport } from "@/routes/api.exports";
import { handleGetWorkspace } from "@/routes/api.workspace";

const BUILT_WORKER_PATH = resolve(process.cwd(), ".output/server/index.mjs");
const VALID_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("Phase 9 — Rigorous Server, Concurrency & Security Smoke Cases", () => {
  let pg: PGlite;
  let sql: SqlClient;
  let b2: ProgrammableB2Client;

  beforeAll(async () => {
    const db = await createMigratedPglite();
    pg = db.pg;
    sql = db.sql;
    await seedTestUsers(pg);
  }, 60_000);

  afterAll(async () => {
    await pg.close();
  });

  beforeEach(async () => {
    await resetWorkspaceTables(pg);
    b2 = createProgrammableB2(TEST_BUCKET_NAME);
    mocks.sql = sql;
    mocks.b2 = b2;
    mocks.actor = TEST_ACTOR_A;
  });

  it("1. Fails closed on CSRF, Origin: null, bad methods, malformed UUIDs, oversized JSON & workspace tampering across all endpoints", async () => {
    // Method checks including GET-only /api/workspace
    const wsPost = await handleGetWorkspace(
      new Request(`${TEST_ORIGIN}/api/workspace`, { method: "POST" }),
    );
    expect(wsPost.status).toBe(405);

    const exportGet = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, { method: "GET" }),
      { sql, b2 },
    );
    expect(exportGet.status).toBe(405);

    // Cross-site / Origin: null / Sec-Fetch-Site checks on mutations
    const badOrigins: RequestInit[] = [
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: "{}",
      },
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "null" },
        body: "{}",
      },
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          "Sec-Fetch-Site": "cross-site",
        },
        body: "{}",
      },
    ];

    for (const init of badOrigins) {
      const batchCsrf = await handlePostBatches(new Request(`${TEST_ORIGIN}/api/batches`, init));
      expect(batchCsrf.status).toBe(403);

      const exportCsrf = await handlePostExport(new Request(`${TEST_ORIGIN}/api/exports`, init), {
        sql,
        b2,
      });
      expect(exportCsrf.status).toBe(403);

      const reviewCsrf = await handleReviewDocument(
        new Request(`${TEST_ORIGIN}/api/documents/${VALID_UUID}/review`, init),
        VALID_UUID,
        { sql },
      );
      expect(reviewCsrf.status).toBe(403);
    }

    // Malformed / whitespace-padded / SQL-injection UUIDs must return 400 (never 500)
    for (const badId of [
      "not-a-uuid",
      ` ${VALID_UUID}`,
      `${VALID_UUID}' OR '1'='1`,
      "00000000-0000-0000-0000-00000000000g",
    ]) {
      const encoded = encodeURIComponent(badId);
      const r1 = await handleGetBatchDetail(
        new Request(`${TEST_ORIGIN}/api/batches/${encoded}`),
        badId,
      );
      const r2 = await handleGetDocumentDetail(
        new Request(`${TEST_ORIGIN}/api/documents/${encoded}`),
        badId,
        { sql },
      );
      const r3 = await handleGetDocumentContent(
        new Request(`${TEST_ORIGIN}/api/documents/${encoded}/content`),
        badId,
        { sql, b2 },
      );
      const r4 = await handleFinalizeBatch(
        new Request(`${TEST_ORIGIN}/api/batches/${encoded}/finalize`, {
          method: "POST",
          headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
          body: "{}",
        }),
        badId,
        { sql, bucketName: TEST_BUCKET_NAME },
      );
      expect([r1.status, r2.status, r3.status, r4.status]).toEqual([400, 400, 400, 400]);
    }

    // Query-string & body workspace_id tampering rejected with 400 on every route
    const tamperQuery = await handleGetWorkspace(
      new Request(`${TEST_ORIGIN}/api/workspace?workspace_id=${VALID_UUID}`),
    );
    expect(tamperQuery.status).toBe(400);

    const tamperList = await handleListDocuments(
      new Request(`${TEST_ORIGIN}/api/documents?workspaceId=${VALID_UUID}`),
      { sql },
    );
    expect(tamperList.status).toBe(400);

    // Int4 offset overflow rejected cleanly without DB error
    const overflowOffset = await handleListDocuments(
      new Request(`${TEST_ORIGIN}/api/documents?offset=9999999999`),
      { sql },
    );
    expect(overflowOffset.status).toBe(400);

    // Oversized / wrong Content-Type / malformed JSON rejected without 500
    const badMimeFinalize = await handleFinalizeBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${VALID_UUID}/finalize`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "text/plain" },
        body: "{}",
      }),
      VALID_UUID,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(badMimeFinalize.status).toBe(415);

    const oversizedBatch = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "x".repeat(70 * 1024),
          files: [{ filename: "a.pdf", sizeBytes: 12 }],
        }),
      }),
    );
    expect(oversizedBatch.status).toBe(413);
  });

  it("2. Handles max 25-file batch lifecycle, partial finalization locks, same-key idempotent batch creation, and single-doc delete to 0 docs", async () => {
    const bytes = buildSyntheticInvoicePdfBytes({ invoiceTag: "MAX25" });

    // Exceeding MAX_FILES_PER_BATCH fails validation with 400
    const tooManyFiles = Array.from({ length: MAX_FILES_PER_BATCH + 1 }, (_, i) => ({
      filename: `over-${i + 1}.pdf`,
      mimeType: "application/pdf",
      sizeBytes: bytes.byteLength,
    }));
    const overRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Over Limit", files: tooManyFiles }),
      }),
    );
    expect(overRes.status).toBe(400);

    // Exact MAX_FILES_PER_BATCH (25) succeeds and disambiguates duplicate names cleanly
    const dupFiles = Array.from({ length: MAX_FILES_PER_BATCH }, () => ({
      filename: "duplicate.pdf",
      mimeType: "application/pdf",
      sizeBytes: bytes.byteLength,
    }));
    const createInit = (key: string, name = "Boundary 25 Batch") =>
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: {
          Origin: TEST_ORIGIN,
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify({ name, files: dupFiles }),
      });

    const createdRes = await handlePostBatches(createInit("smoke9-max25-key"));
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string; originalFilename: string }>;
      idempotentReplay: boolean;
    };
    expect(created.idempotentReplay).toBe(false);
    expect(created.documents).toHaveLength(MAX_FILES_PER_BATCH);
    expect(new Set(created.documents.map((d) => d.originalFilename)).size).toBe(
      MAX_FILES_PER_BATCH,
    );

    // Exact same Idempotency-Key + payload returns 200 replay; changed payload returns 409
    const replayRes = await handlePostBatches(createInit("smoke9-max25-key"));
    expect(replayRes.status).toBe(200);
    const replay = (await replayRes.json()) as { batch: { id: string }; idempotentReplay: boolean };
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.batch.id).toBe(created.batch.id);

    const mismatchRes = await handlePostBatches(createInit("smoke9-max25-key", "Changed Name"));
    expect(mismatchRes.status).toBe(409);

    // Upload only first doc, expire 2nd lease, finalize with allowIncomplete=true -> partial & locked
    const firstDoc = created.documents[0]!;
    const secondDoc = created.documents[1]!;

    const upRes = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${firstDoc.id}/upload`, {
        method: "PUT",
        headers: {
          Origin: TEST_ORIGIN,
          "Content-Type": "application/pdf",
          "Content-Length": String(bytes.byteLength),
        },
        body: bytes as unknown as BodyInit,
      }),
      firstDoc.id,
      { sql, b2 },
    );
    expect(upRes.status).toBe(200);

    // Put 2nd doc into expired uploading lease
    const { claimDocumentUploadAttempt } = await import("@/lib/server/documents");
    const staleClaim = await claimDocumentUploadAttempt(sql, {
      workspaceId: (await pg.query<{ id: string }>(`SELECT "id" FROM "workspaces" LIMIT 1`))
        .rows[0]!.id,
      documentId: secondDoc.id,
      bucketName: TEST_BUCKET_NAME,
      declaredSizeBytes: bytes.byteLength,
    });
    await expireDocumentUploadLease(pg, secondDoc.id, 300);

    const finalizeStrict = await handleFinalizeBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${created.batch.id}/finalize`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ allowIncomplete: false }),
      }),
      created.batch.id,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(finalizeStrict.status).toBe(409);

    const finalizePartial = await handleFinalizeBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${created.batch.id}/finalize`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ allowIncomplete: true }),
      }),
      created.batch.id,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(finalizePartial.status).toBe(200);
    const finalizedJson = (await finalizePartial.json()) as {
      batch: { status: string; finalizedAt: string | null };
      documents: Array<{ id: string; status: string }>;
    };
    expect(finalizedJson.batch.status).toBe("partial");
    expect(finalizedJson.batch.finalizedAt).not.toBeNull();
    expect(finalizedJson.documents.filter((d) => d.status === "failed")).toHaveLength(
      MAX_FILES_PER_BATCH - 1,
    );

    // Reaped upload key recorded in outbox cleanly
    const outbox = await pg.query<{ storage_key: string }>(
      `SELECT "storage_key" FROM "storage_cleanup_outbox" WHERE "document_id" = $1::uuid`,
      [secondDoc.id],
    );
    expect(outbox.rows.map((r) => r.storage_key)).toContain(staleClaim.storageKey);

    // Sealed batch blocks uploads and individual deletes with 409 BATCH_FINALIZED
    const sealedUpload = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${secondDoc.id}/upload`, {
        method: "PUT",
        headers: {
          Origin: TEST_ORIGIN,
          "Content-Type": "application/pdf",
          "Content-Length": String(bytes.byteLength),
        },
        body: bytes as unknown as BodyInit,
      }),
      secondDoc.id,
      { sql, b2 },
    );
    expect(sealedUpload.status).toBe(409);

    const sealedDelete = await handleDeleteDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${firstDoc.id}`, {
        method: "DELETE",
        headers: { Origin: TEST_ORIGIN },
      }),
      firstDoc.id,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(sealedDelete.status).toBe(409);

    // Separate single-doc unfinalized batch deleted to 0 docs cleanly
    const soloRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Solo Delete",
          files: [
            { filename: "solo.pdf", mimeType: "application/pdf", sizeBytes: bytes.byteLength },
          ],
        }),
      }),
    );
    const solo = (await soloRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string }>;
    };
    const delDoc = await handleDeleteDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${solo.documents[0]!.id}`, {
        method: "DELETE",
        headers: { Origin: TEST_ORIGIN },
      }),
      solo.documents[0]!.id,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(delDoc.status).toBe(200);
    const delDetail = await handleGetBatchDetail(
      new Request(`${TEST_ORIGIN}/api/batches/${solo.batch.id}`),
      solo.batch.id,
    );
    expect(delDetail.status).toBe(200);
    const delDetailJson = (await delDetail.json()) as {
      batch: { status: string };
      documents: unknown[];
    };
    expect(delDetailJson.documents).toHaveLength(0);
    expect(delDetailJson.batch.status).toBe("failed");
  });

  it("3. Bounds X-Gathr-Export-Failures header on 25+ long-filename failures while keeping manifest.json/ERRORS.txt complete and sanitizing formulas/corrupt B2", async () => {
    const validBytes = buildSyntheticInvoicePdfBytes({ invoiceTag: "VALID-EXPORT" });
    const longStem = "L".repeat(210);
    const batch25Res = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Long Filename Partial ZIP Batch",
          files: [
            {
              filename: "=cmd+calc!A0.pdf",
              mimeType: "application/pdf",
              sizeBytes: validBytes.byteLength,
            },
            ...Array.from({ length: 24 }, (_, idx) => ({
              filename: `${longStem}-${idx + 1}.pdf`,
              mimeType: "application/pdf",
              sizeBytes: validBytes.byteLength,
            })),
          ],
        }),
      }),
    );
    expect(batch25Res.status).toBe(201);
    const batch25 = (await batch25Res.json()) as {
      batch: { id: string };
      documents: Array<{ id: string; originalFilename: string }>;
    };

    // Upload only the first formula-named document so 24 long-named documents remain unuploaded
    const doc0 = batch25.documents[0]!;
    const up0 = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${doc0.id}/upload`, {
        method: "PUT",
        headers: {
          Origin: TEST_ORIGIN,
          "Content-Type": "application/pdf",
          "Content-Length": String(validBytes.byteLength),
        },
        body: validBytes as unknown as BodyInit,
      }),
      doc0.id,
      { sql, b2 },
    );
    expect(up0.status).toBe(200);

    // Batch 2 adds one corrupt B2 object & one more failed doc so workspace ZIP triggers > 25 total failures
    const batchCorruptRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Corrupt Edge Batch",
          files: [
            {
              filename: `${longStem}-25.pdf`,
              mimeType: "application/pdf",
              sizeBytes: validBytes.byteLength,
            },
            {
              filename: `${longStem}-26.pdf`,
              mimeType: "application/pdf",
              sizeBytes: validBytes.byteLength,
            },
          ],
        }),
      }),
    );
    const batchCorrupt = (await batchCorruptRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string }>;
    };
    const corruptDoc = batchCorrupt.documents[0]!;
    const upCorrupt = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${corruptDoc.id}/upload`, {
        method: "PUT",
        headers: {
          Origin: TEST_ORIGIN,
          "Content-Type": "application/pdf",
          "Content-Length": String(validBytes.byteLength),
        },
        body: validBytes as unknown as BodyInit,
      }),
      corruptDoc.id,
      { sql, b2 },
    );
    expect(upCorrupt.status).toBe(200);

    const corruptKeyRow = await pg.query<{ storage_key: string }>(
      `SELECT "storage_key" FROM "documents" WHERE "id" = $1::uuid`,
      [corruptDoc.id],
    );
    const corruptKey = corruptKeyRow.rows[0]!.storage_key;
    b2.objects.set(
      corruptKey,
      new TextEncoder().encode("CORRUPT-BYTES".padEnd(validBytes.byteLength, "!")),
    );

    // Verify GET /content rejects corrupt stored PDF without leaking key
    const badContentRes = await handleGetDocumentContent(
      new Request(`${TEST_ORIGIN}/api/documents/${corruptDoc.id}/content`),
      corruptDoc.id,
      { sql, b2 },
    );
    expect(badContentRes.status).toBe(502);
    const badContentText = await badContentRes.text();
    expect(badContentText).not.toContain(corruptKey);

    // Export workspace ZIP -> 1 included valid PDF + 26 failures (25 long filenames + 1 corrupt)
    const zipRes = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ format: "zip", scope: "workspace" }),
      }),
      { sql, b2 },
    );
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("X-Gathr-Export-Status")).toBe("partial");
    expect(zipRes.headers.get("X-Gathr-Export-Included-Count")).toBe("1");
    expect(zipRes.headers.get("X-Gathr-Export-Failed-Count")).toBe("26");

    const failuresHeader = zipRes.headers.get("X-Gathr-Export-Failures");
    expect(failuresHeader).toBeTruthy();
    expect(failuresHeader!.length).toBeLessThanOrEqual(4096);
    const parsedHeaderFailures = JSON.parse(decodeURIComponent(failuresHeader!)) as Array<{
      documentId: string;
      filename: string;
      code: string;
    }>;
    expect(Array.isArray(parsedHeaderFailures)).toBe(true);
    expect(parsedHeaderFailures.length).toBeGreaterThan(0);

    const zip = await JSZip.loadAsync(await zipRes.arrayBuffer());
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string")) as {
      failedCount: number;
      failures: Array<{ filename: string; code: string }>;
    };
    expect(manifest.failedCount).toBe(26);
    expect(manifest.failures).toHaveLength(26);

    const errorsTxt = await zip.file("ERRORS.txt")!.async("string");
    expect(errorsTxt).toContain("OBJECT_CORRUPT");
    expect(errorsTxt).not.toContain(corruptKey);

    // Formula neutralization in XLSX (explicit string cell with no formula AST) & CSV (' prefix)
    expect(doc0.originalFilename).toBe("=cmd+calc!A0.pdf");

    const csvRes = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ format: "csv", scope: "batch", batchId: batch25.batch.id }),
      }),
      { sql, b2 },
    );
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain("'=cmd+calc!A0.pdf");

    const xlsxRes = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ format: "xlsx", scope: "batch", batchId: batch25.batch.id }),
      }),
      { sql, b2 },
    );
    expect(xlsxRes.status).toBe(200);
    const wb = XLSX.read(new Uint8Array(await xlsxRes.arrayBuffer()), { type: "array" });
    const sheet = wb.Sheets[wb.SheetNames[0]!]!;
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet);
    const formulaRowIdx = rows.findIndex((r) => String(r["Document ID"]) === doc0.id);
    expect(formulaRowIdx).toBeGreaterThanOrEqual(0);
    const filenameCell = sheet[
      XLSX.utils.encode_cell({ r: formulaRowIdx + 1, c: 1 })
    ] as XLSX.CellObject;
    expect(filenameCell.t).toBe("s");
    expect(filenameCell.v).toBe("=cmd+calc!A0.pdf");
    expect(filenameCell.f).toBeUndefined();
  });

  it("4. Serializes 2-worker cleanup outbox contention, live-reference guard & upload-vs-cancel races without orphaned state", async () => {
    const bytes = buildSyntheticInvoicePdfBytes({ invoiceTag: "RACE-CLEANUP" });
    const createRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Concurrency & Outbox Stress",
          files: [
            { filename: "race-1.pdf", mimeType: "application/pdf", sizeBytes: bytes.byteLength },
            { filename: "race-2.pdf", mimeType: "application/pdf", sizeBytes: bytes.byteLength },
            { filename: "race-3.pdf", mimeType: "application/pdf", sizeBytes: bytes.byteLength },
          ],
        }),
      }),
    );
    const created = (await createRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string }>;
    };

    for (const d of created.documents) {
      const up = await handleUploadDocument(
        new Request(`${TEST_ORIGIN}/api/documents/${d.id}/upload`, {
          method: "PUT",
          headers: {
            Origin: TEST_ORIGIN,
            "Content-Type": "application/pdf",
            "Content-Length": String(bytes.byteLength),
          },
          body: bytes as unknown as BodyInit,
        }),
        d.id,
        { sql, b2 },
      );
      expect(up.status).toBe(200);
    }

    // Completed upload must remain protected from destructive cancellation (returns 200 cancelled: false, status: "uploaded")
    const cancelUploaded = await handleCancelDocumentUpload(
      new Request(`${TEST_ORIGIN}/api/documents/${created.documents[0]!.id}/cancel`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: "{}",
      }),
      created.documents[0]!.id,
      { sql, b2 },
    );
    expect(cancelUploaded.status).toBe(200);
    const cancelUploadedJson = (await cancelUploaded.json()) as {
      cancelled: boolean;
      document: { status: string };
    };
    expect(cancelUploadedJson.cancelled).toBe(false);
    expect(cancelUploadedJson.document.status).toBe("uploaded");

    // Delete doc 0 while doc 1 & doc 2 stay live; verify live reference guard refuses cleaning doc 1's key if injected
    const doc1KeyRow = await pg.query<{ storage_key: string }>(
      `SELECT "storage_key" FROM "documents" WHERE "id" = $1::uuid`,
      [created.documents[1]!.id],
    );
    await pg.query(
      `INSERT INTO "storage_cleanup_outbox" ("storage_key", "bucket_name", "reason")
       VALUES ($1::text, $2::text, 'orphaned_attempt')`,
      [doc1KeyRow.rows[0]!.storage_key, TEST_BUCKET_NAME],
    );

    const delBatch = await handleDeleteBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${created.batch.id}`, {
        method: "DELETE",
        headers: { Origin: TEST_ORIGIN },
      }),
      created.batch.id,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(delBatch.status).toBe(200);

    // Concurrent heartbeat on already-deleted document returns 404 safely
    const hbDeleted = await handleHeartbeatDocumentUpload(
      new Request(`${TEST_ORIGIN}/api/documents/${created.documents[0]!.id}/heartbeat`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ attemptId: VALID_UUID }),
      }),
      created.documents[0]!.id,
      { sql },
    );
    expect(hbDeleted.status).toBe(404);

    // First delete doc 1's outbox non-retryable 403 simulation + 2 parallel workers
    b2.setDeleteFault((key) => {
      if (key.includes(created.documents[2]!.id)) {
        throw makeB2Error(403, "AccessDenied", false);
      }
    });

    await makeCleanupJobsDueNow(pg);
    const [w1, w2] = await Promise.all([
      processCleanupOutbox(sql, b2, { workerId: "smoke-worker-1" }),
      processCleanupOutbox(sql, b2, { workerId: "smoke-worker-2" }),
    ]);

    expect(w1.completed + w2.completed).toBe(2);
    expect(w1.deadLettered + w2.deadLettered).toBe(1);

    const statuses = await pg.query<{ status: string }>(
      `SELECT "status" FROM "storage_cleanup_outbox" ORDER BY "status"`,
    );
    expect(statuses.rows.map((r) => r.status)).toEqual(["completed", "completed", "dead_letter"]);

    // Confirm runScheduledMaintenance returns cleanly when nothing is due
    const idleMaint = await runScheduledMaintenance({ sql, b2 });
    expect(idleMaint.cleanup?.claimed).toBe(0);
  });

  it("5. Compiled Nitro Worker dispatches all Phase 1–9 API endpoints with method/auth enforcement and excludes maintenance HTTP paths", async () => {
    if (!existsSync(BUILT_WORKER_PATH)) {
      throw new Error(
        `Built Nitro worker not found at ${BUILT_WORKER_PATH}. Run npm run build first.`,
      );
    }

    const mod = (await import(pathToFileURL(BUILT_WORKER_PATH).href)) as {
      default: {
        fetch: (
          req: Request,
          env: Record<string, unknown>,
          ctx: { waitUntil: () => void; passThroughOnException: () => void },
        ) => Promise<Response>;
      };
    };
    const workerCtx = { waitUntil() {}, passThroughOnException() {} };

    const methodChecks: Array<{ path: string; method: string; expected: number[] }> = [
      { path: "/api/workspace", method: "POST", expected: [405] },
      { path: "/api/batches", method: "DELETE", expected: [405] },
      { path: `/api/batches/${VALID_UUID}`, method: "POST", expected: [405] },
      { path: `/api/batches/${VALID_UUID}/finalize`, method: "GET", expected: [405] },
      { path: "/api/documents", method: "POST", expected: [405] },
      { path: `/api/documents/${VALID_UUID}`, method: "POST", expected: [405] },
      { path: `/api/documents/${VALID_UUID}/upload`, method: "GET", expected: [405] },
      { path: `/api/documents/${VALID_UUID}/heartbeat`, method: "GET", expected: [405] },
      { path: `/api/documents/${VALID_UUID}/cancel`, method: "GET", expected: [405] },
      { path: `/api/documents/${VALID_UUID}/content`, method: "POST", expected: [405] },
      { path: `/api/documents/${VALID_UUID}/review`, method: "GET", expected: [405] },
      { path: "/api/exports", method: "GET", expected: [405] },
    ];

    for (const check of methodChecks) {
      const res = await mod.default.fetch(
        new Request(`${TEST_ORIGIN}${check.path}`, { method: check.method }),
        {},
        workerCtx,
      );
      expect(check.expected, `${check.method} ${check.path}`).toContain(res.status);
    }

    // Internal maintenance/cron paths must NEVER expose public HTTP endpoints
    for (const internalPath of ["/api/maintenance", "/api/cron/cleanup", "/_cron/maintenance"]) {
      const res = await mod.default.fetch(
        new Request(`${TEST_ORIGIN}${internalPath}`, { method: "POST" }),
        {},
        workerCtx,
      );
      expect(res.status).toBe(404);
    }

    // Authenticated requests without DB/cookie fail closed (401/503) without stack traces
    for (const [method, path, body] of [
      ["GET", "/api/workspace", undefined],
      ["GET", "/api/batches", undefined],
      ["POST", `/api/batches/${VALID_UUID}/finalize`, "{}"],
      ["POST", "/api/exports", JSON.stringify({ format: "csv", scope: "workspace" })],
    ] as const) {
      const res = await mod.default.fetch(
        new Request(`${TEST_ORIGIN}${path}`, {
          method,
          headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
          ...(body ? { body } : {}),
        }),
        {},
        workerCtx,
      );
      expect([401, 503]).toContain(res.status);
      const text = await res.text();
      expect(text.toLowerCase()).not.toContain("stack");
      expect(text.toLowerCase()).not.toContain("postgresql://");
    }

    // Explicitly switch actor to B and verify unused actor export works cleanly
    mocks.actor = TEST_ACTOR_B;
    const bList = await handleGetBatches(new Request(`${TEST_ORIGIN}/api/batches`));
    expect(bList.status).toBe(200);
  }, 45_000);
});

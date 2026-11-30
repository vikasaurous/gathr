// @vitest-environment node
/**
 * Phase 9 — Cross-Workspace Authorization Matrix, Failure Injection, and
 * Regression Verification Suite (Local Integration + Built Nitro Smoke).
 *
 * Covers:
 *   - Acceptance Check 8: Every API operation attempted across workspace boundaries
 *     (list, detail, upload, heartbeat, cancel, finalize, content, review, export,
 *      single document deletion, batch deletion) with zero exposure or mutation.
 *   - Failure injection: network stream interruption, DB commit/outbox errors,
 *     B2 transient & permanent errors, stale upload leases, cancellation races,
 *     and cleanup retry / dead-letter escalation.
 *   - Regression guardrails across auth/session boundaries, review concurrency,
 *     export formula/metadata invariants, and compiled Nitro Worker bundle smoke.
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import JSZip from "jszip";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlClient } from "@/lib/server/sql";
import {
  buildSyntheticInvoicePdfBytes,
  createMigratedPglite,
  createProgrammableB2,
  expireCleanupProcessingLeases,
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
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequestHeaders: vi.fn(() => new Headers()),
  setResponseHeader: vi.fn(),
}));
vi.mock("@/lib/auth/server", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => mocks.actor),
    },
  },
}));
vi.mock("@/lib/server/sql", () => ({
  getSql: () => {
    if (!mocks.sql) throw new Error("Test SQL not initialized");
    return mocks.sql;
  },
}));

import { toClientSession } from "@/lib/auth/functions";
import type { Session } from "@/lib/auth/server";
import { persistedDocumentsToCsv } from "@/lib/gathr/export";
import { claimDocumentUploadAttempt, commitDocumentUploadAttempt } from "@/lib/server/documents";
import { processCleanupOutbox, reconcileStaleUploadAttempts } from "@/lib/server/lifecycle";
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

const BUILT_WORKER_PATH = fileURLToPath(new URL("../../.output/server/index.mjs", import.meta.url));

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe("Phase 9 — Cross-Workspace Boundary, Failure Injection, and Regression Suite", () => {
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
    mocks.actor = TEST_ACTOR_A;
  });

  async function seedWorkspaceABatchWithUploadedAndPendingDocs() {
    mocks.actor = TEST_ACTOR_A;
    const uploadedBytes = buildSyntheticInvoicePdfBytes({
      invoiceTag: "WS-A-UP",
      vendorLabel: "Workspace A Confidential",
    });
    const pendingBytes = buildSyntheticInvoicePdfBytes({
      invoiceTag: "WS-A-PEND",
      vendorLabel: "Workspace A Pending",
      extraPaddingBytes: 40,
    });

    const createRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          name: "Workspace A Private Batch",
          files: [
            {
              filename: "ws-a-uploaded.pdf",
              mimeType: "application/pdf",
              sizeBytes: uploadedBytes.byteLength,
            },
            {
              filename: "ws-a-pending.pdf",
              mimeType: "application/pdf",
              sizeBytes: pendingBytes.byteLength,
            },
          ],
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string; originalFilename: string }>;
    };

    const uploadedDoc = created.documents.find((d) => d.originalFilename === "ws-a-uploaded.pdf")!;
    const pendingDoc = created.documents.find((d) => d.originalFilename === "ws-a-pending.pdf")!;

    const upInit: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(uploadedBytes.byteLength),
        Origin: TEST_ORIGIN,
      },
      body: streamFromBytes(uploadedBytes),
      duplex: "half",
    };
    const upRes = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${uploadedDoc.id}/upload`, upInit),
      uploadedDoc.id,
      { sql, b2 },
    );
    expect(upRes.status).toBe(200);

    const revRes = await handleReviewDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${uploadedDoc.id}/review`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: TEST_ORIGIN,
          "Idempotency-Key": "ws-a-verify-1",
        },
        body: JSON.stringify({
          reviewStatus: "verified",
          expectedReviewStatus: null,
          expectedReviewVersion: 0,
        }),
      }),
      uploadedDoc.id,
      { sql },
    );
    expect(revRes.status).toBe(200);

    return {
      batchId: created.batch.id,
      uploadedDocId: uploadedDoc.id,
      pendingDocId: pendingDoc.id,
      uploadedBytes,
      pendingBytes,
    };
  }

  it("8. Enforces strict cross-workspace isolation across all 13 operations without exposing or mutating Workspace A data", async () => {
    const wsA = await seedWorkspaceABatchWithUploadedAndPendingDocs();

    // Workspace B authenticates and creates one own document so mixed-ID export test can run
    mocks.actor = TEST_ACTOR_B;
    const wsBBytes = buildSyntheticInvoicePdfBytes({ invoiceTag: "WS-B-OWN" });
    const createBRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          name: "Workspace B Own Batch",
          files: [
            {
              filename: "ws-b-own.pdf",
              mimeType: "application/pdf",
              sizeBytes: wsBBytes.byteLength,
            },
          ],
        }),
      }),
    );
    const createdB = (await createBRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string }>;
    };
    const wsBDocId = createdB.documents[0]!.id;

    // 1. Batch list excludes A's batch
    const listBatchesRes = await handleGetBatches(new Request(`${TEST_ORIGIN}/api/batches`));
    expect(listBatchesRes.status).toBe(200);
    const listBatchesJson = (await listBatchesRes.json()) as { batches: Array<{ id: string }> };
    expect(listBatchesJson.batches.map((b) => b.id)).toEqual([createdB.batch.id]);

    // 2. Batch detail returns 404
    const detailRes = await handleGetBatchDetail(
      new Request(`${TEST_ORIGIN}/api/batches/${wsA.batchId}`),
      wsA.batchId,
    );
    expect(detailRes.status).toBe(404);

    // 3. Upload to A's pending document returns 404
    const crossUpInit: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(wsA.pendingBytes.byteLength),
        Origin: TEST_ORIGIN,
      },
      body: streamFromBytes(wsA.pendingBytes),
      duplex: "half",
    };
    const crossUpRes = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${wsA.pendingDocId}/upload`, crossUpInit),
      wsA.pendingDocId,
      { sql, b2 },
    );
    expect(crossUpRes.status).toBe(404);

    // 4. Heartbeat on A's document returns 404
    const crossHbRes = await handleHeartbeatDocumentUpload(
      new Request(`${TEST_ORIGIN}/api/documents/${wsA.pendingDocId}/heartbeat`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ attemptId: "11111111-1111-4111-8111-111111111111" }),
      }),
      wsA.pendingDocId,
      { sql },
    );
    expect(crossHbRes.status).toBe(404);

    // 5. Cancel on A's document returns 404
    const crossCancelRes = await handleCancelDocumentUpload(
      new Request(`${TEST_ORIGIN}/api/documents/${wsA.pendingDocId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: "{}",
      }),
      wsA.pendingDocId,
      { sql, b2 },
    );
    expect(crossCancelRes.status).toBe(404);

    // 6. Finalize A's batch returns 404
    const crossFinalizeRes = await handleFinalizeBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${wsA.batchId}/finalize`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ allowIncomplete: true }),
      }),
      wsA.batchId,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(crossFinalizeRes.status).toBe(404);

    // 7. Document list & review counts exclude A's documents
    const listDocsRes = await handleListDocuments(new Request(`${TEST_ORIGIN}/api/documents`), {
      sql,
    });
    expect(listDocsRes.status).toBe(200);
    const listDocsJson = (await listDocsRes.json()) as {
      documents: Array<{ id: string }>;
      counts: { total: number; verified: number };
    };
    expect(listDocsJson.documents.map((d) => d.id)).toEqual([wsBDocId]);
    expect(listDocsJson.counts.total).toBe(1);
    expect(listDocsJson.counts.verified).toBe(0);

    // 8. Document detail on A's doc returns 404
    const crossDocDetailRes = await handleGetDocumentDetail(
      new Request(`${TEST_ORIGIN}/api/documents/${wsA.uploadedDocId}`),
      wsA.uploadedDocId,
      { sql },
    );
    expect(crossDocDetailRes.status).toBe(404);

    // 9. Document content stream on A's doc returns 404
    const crossContentRes = await handleGetDocumentContent(
      new Request(`${TEST_ORIGIN}/api/documents/${wsA.uploadedDocId}/content`),
      wsA.uploadedDocId,
      { sql, b2 },
    );
    expect(crossContentRes.status).toBe(404);

    // 10. Review decision on A's doc returns 404
    const crossReviewRes = await handleReviewDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${wsA.uploadedDocId}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ reviewStatus: "needs_review" }),
      }),
      wsA.uploadedDocId,
      { sql },
    );
    expect(crossReviewRes.status).toBe(404);

    // 11. Export scoping across workspaces: batchId -> 404, documentIds -> 404, mixed -> only B's doc
    const crossBatchExportRes = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ format: "zip", scope: "batch", batchId: wsA.batchId }),
      }),
      { sql, b2 },
    );
    expect(crossBatchExportRes.status).toBe(404);

    const crossDocExportRes = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          format: "csv",
          scope: "workspace",
          documentIds: [wsA.uploadedDocId],
        }),
      }),
      { sql, b2 },
    );
    expect(crossDocExportRes.status).toBe(404);

    const mixedExportRes = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          format: "csv",
          scope: "workspace",
          documentIds: [wsBDocId, wsA.uploadedDocId],
        }),
      }),
      { sql, b2 },
    );
    expect(mixedExportRes.status).toBe(200);
    const mixedCsv = await mixedExportRes.text();
    expect(mixedCsv).toContain("ws-b-own.pdf");
    expect(mixedCsv).not.toContain("ws-a-uploaded.pdf");

    // 12. Single document delete on A's doc returns 404
    const crossDocDeleteRes = await handleDeleteDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${wsA.pendingDocId}`, {
        method: "DELETE",
        headers: { Origin: TEST_ORIGIN },
      }),
      wsA.pendingDocId,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(crossDocDeleteRes.status).toBe(404);

    // 13. Batch delete on A's batch returns 404
    const crossBatchDeleteRes = await handleDeleteBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${wsA.batchId}`, {
        method: "DELETE",
        headers: { Origin: TEST_ORIGIN },
      }),
      wsA.batchId,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(crossBatchDeleteRes.status).toBe(404);

    // Verify Workspace A state & B2 object remain completely intact
    mocks.actor = TEST_ACTOR_A;
    const verifyDetailRes = await handleGetBatchDetail(
      new Request(`${TEST_ORIGIN}/api/batches/${wsA.batchId}`),
      wsA.batchId,
    );
    expect(verifyDetailRes.status).toBe(200);
    const verifyDetail = (await verifyDetailRes.json()) as {
      batch: { finalizedAt: string | null };
      documents: Array<{ id: string; status: string; reviewStatus: string | null }>;
    };
    expect(verifyDetail.batch.finalizedAt).toBeNull();
    expect(verifyDetail.documents).toHaveLength(2);
    expect(verifyDetail.documents.find((d) => d.id === wsA.uploadedDocId)?.reviewStatus).toBe(
      "verified",
    );
    expect(verifyDetail.documents.find((d) => d.id === wsA.pendingDocId)?.status).toBe(
      "pending_upload",
    );
    expect(b2.objects.size).toBe(1);

    // Also verify client workspaceId tampering & unauthenticated rejection
    const tamperRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          workspaceId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
          name: "Tampered",
          files: [{ filename: "t.pdf", sizeBytes: 20 }],
        }),
      }),
    );
    expect(tamperRes.status).toBe(400);

    mocks.actor = null;
    const unauthRes = await handleGetBatches(new Request(`${TEST_ORIGIN}/api/batches`));
    expect(unauthRes.status).toBe(401);
  });

  it("Injects network interruption, DB errors, B2 errors, stale leases, cancellation races, and cleanup retries", async () => {
    mocks.actor = TEST_ACTOR_A;
    const bytes = buildSyntheticInvoicePdfBytes({
      invoiceTag: "FAIL-INJ-01",
      extraPaddingBytes: 80,
    });
    const createRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          name: "Failure Injection Batch",
          files: [
            { filename: "fault-doc.pdf", mimeType: "application/pdf", sizeBytes: bytes.byteLength },
          ],
        }),
      }),
    );
    const created = (await createRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string }>;
    };
    const batchId = created.batch.id;
    const docId = created.documents[0]!.id;
    const wsId = (
      await pg.query<{ workspace_id: string }>(
        `SELECT "workspace_id" FROM "batches" WHERE "id" = $1`,
        [batchId],
      )
    ).rows[0]!.workspace_id;

    // 1. Mid-stream network interruption during upload -> 499, failed status, outbox cleanup queued
    // highWaterMark: 0 ensures chunk 2 pull only fires when B2 putObject pulls past the buffered header chunk.
    const abortCtrl = new AbortController();
    let pulledFirstChunk = false;
    const interruptedStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (!pulledFirstChunk) {
            pulledFirstChunk = true;
            controller.enqueue(bytes.subarray(0, 64));
            return;
          }
          abortCtrl.abort(new DOMException("Client disconnected mid-stream", "AbortError"));
        },
      },
      { highWaterMark: 0 },
    );
    const interruptedInit: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(bytes.byteLength),
        Origin: TEST_ORIGIN,
      },
      body: interruptedStream,
      duplex: "half",
      signal: abortCtrl.signal,
    };
    const interruptedRes = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/upload`, interruptedInit),
      docId,
      { sql, b2 },
    );
    const interruptedBody = await interruptedRes.clone().text();
    expect(interruptedRes.status, interruptedBody).toBe(499);
    const outboxAfterAbort = await pg.query<{ reason: string; status: string }>(
      `SELECT "reason", "status" FROM "storage_cleanup_outbox" WHERE "document_id" = $1`,
      [docId],
    );
    expect(outboxAfterAbort.rows).toHaveLength(1);
    expect(outboxAfterAbort.rows[0]!.reason).toBe("upload_failed");

    // 2. Database error during commit after B2 putObject succeeds -> upload rejected 500 + orphaned_attempt outbox
    const failCommitSql: SqlClient = {
      query: async (text, params = []) => {
        if (
          text.includes("SET\n           \"status\" = 'uploaded'") ||
          text.includes('"status" = \'uploaded\',\n           "storage_key"')
        ) {
          throw Object.assign(new Error("Simulated Neon commit connection drop"), {
            code: "08006",
          });
        }
        return sql.query(text, params);
      },
    };
    const dbErrInit: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(bytes.byteLength),
        Origin: TEST_ORIGIN,
      },
      body: streamFromBytes(bytes),
      duplex: "half",
    };
    const dbErrRes = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/upload`, dbErrInit),
      docId,
      { sql: failCommitSql, b2 },
    );
    expect(dbErrRes.status).toBe(500);
    const docAfterCommitErr = await pg.query<{ status: string; storage_key: string | null }>(
      `SELECT "status", "storage_key" FROM "documents" WHERE "id" = $1`,
      [docId],
    );
    expect(docAfterCommitErr.rows[0]).toEqual({ status: "failed", storage_key: null });
    expect(b2.objects.size).toBe(1); // Orphan object exists in B2 and must be cleaned by outbox
    await processCleanupOutbox(sql, b2);
    expect(b2.objects.size).toBe(0);

    // 3. Stale lease expiration & late commit race: Attempt 1 expires, Attempt 2 wins cleanly
    const claim1 = await claimDocumentUploadAttempt(sql, {
      workspaceId: wsId,
      documentId: docId,
      bucketName: TEST_BUCKET_NAME,
      declaredSizeBytes: bytes.byteLength,
      leaseSeconds: 60,
    });
    await expireDocumentUploadLease(pg, docId, 120);
    const reaperRes = await reconcileStaleUploadAttempts(sql, { bucketName: TEST_BUCKET_NAME });
    expect(reaperRes.reconciled).toBe(1);

    // Late Attempt 1 commit fails with 409 and queues orphaned_attempt
    await expect(
      commitDocumentUploadAttempt(sql, {
        workspaceId: wsId,
        documentId: docId,
        attemptId: claim1.attemptId,
        storageKey: claim1.storageKey,
        bucketName: TEST_BUCKET_NAME,
      }),
    ).rejects.toMatchObject({ status: 409 });
    // Flush the expired/orphaned Attempt 1 cleanup row before later batch-deletion assertions.
    await processCleanupOutbox(sql, b2);

    // Fresh Attempt 2 upload succeeds
    const okInit: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(bytes.byteLength),
        Origin: TEST_ORIGIN,
      },
      body: streamFromBytes(bytes),
      duplex: "half",
    };
    const okUpRes = await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/upload`, okInit),
      docId,
      { sql, b2 },
    );
    expect(okUpRes.status).toBe(200);

    // 4. Cancellation race against already-uploaded document preserves uploaded status
    const lateCancelRes = await handleCancelDocumentUpload(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: "{}",
      }),
      docId,
      { sql, b2 },
    );
    expect(lateCancelRes.status).toBe(200);
    const lateCancelBody = (await lateCancelRes.json()) as {
      cancelled: boolean;
      document: { status: string };
    };
    expect(lateCancelBody.cancelled).toBe(false);
    expect(lateCancelBody.document.status).toBe("uploaded");

    // 5. B2 errors during retrieval & ZIP export
    b2.setGetFault(() => {
      throw makeB2Error(503, "ServiceUnavailable", true);
    });
    const content502Res = await handleGetDocumentContent(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/content`),
      docId,
      { sql, b2 },
    );
    expect(content502Res.status).toBe(502);

    const zip422Res = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ format: "zip", scope: "batch", batchId }),
      }),
      { sql, b2 },
    );
    expect(zip422Res.status).toBe(422);
    b2.resetFaults();

    // 6. DB error during batch deletion outbox insert rolls back deletion atomically
    const failDeleteSql: SqlClient = {
      query: async (text, params = []) => {
        if (text.includes('DELETE FROM "batches"') && text.includes("'batch_deleted'")) {
          throw Object.assign(new Error("Simulated outbox write failure"), { code: "08006" });
        }
        return sql.query(text, params);
      },
    };
    const delErrRes = await handleDeleteBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${batchId}`, {
        method: "DELETE",
        headers: { Origin: TEST_ORIGIN },
      }),
      batchId,
      { sql: failDeleteSql, bucketName: TEST_BUCKET_NAME },
    );
    expect(delErrRes.status).toBe(500);
    expect(
      (await pg.query(`SELECT "id" FROM "batches" WHERE "id" = $1`, [batchId])).rows,
    ).toHaveLength(1);

    // 7. Real batch deletion -> cleanup worker retry -> dead_letter after non-retryable 403 error
    const realDelRes = await handleDeleteBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${batchId}`, {
        method: "DELETE",
        headers: { Origin: TEST_ORIGIN },
      }),
      batchId,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(realDelRes.status).toBe(200);

    // Simulate expired processing worker lease + retryable 503 + eventual permanent 403 dead-letter
    await makeCleanupJobsDueNow(pg);
    b2.setDeleteFault(() => {
      throw makeB2Error(503, "ServiceUnavailable", true);
    });
    const retryRes = await processCleanupOutbox(sql, b2, { baseRetrySeconds: 1 });
    expect(retryRes.retried).toBe(1);

    await makeCleanupJobsDueNow(pg);
    b2.setDeleteFault(() => {
      throw makeB2Error(403, "AccessDenied", false);
    });
    const deadRes = await processCleanupOutbox(sql, b2, { baseRetrySeconds: 1 });
    expect(deadRes.deadLettered).toBe(1);

    // Also ensure expired processing leases beyond max_attempts dead-letter cleanly
    await pg.query(
      `INSERT INTO "storage_cleanup_outbox" ("storage_key", "bucket_name", "reason", "status", "attempt_count", "max_attempts", "worker_id", "locked_until")
       VALUES ('gathr/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002/00000000-0000-4000-8000-000000000003.pdf', $1, 'orphaned_attempt', 'processing', 5, 5, 'dead-worker', clock_timestamp() - interval '60 seconds')`,
      [TEST_BUCKET_NAME],
    );
    await expireCleanupProcessingLeases(pg, 60);
    const expiredDead = await runScheduledMaintenance({ sql, b2 });
    expect(expiredDead.cleanup?.deadLetteredExpired).toBe(1);
  });

  it("Regresses auth sanitization, review optimistic concurrency, export CWE-1236 safety, and compiled Nitro Worker entrypoints", async () => {
    // 1. Auth session token & IP stripping regression
    const rawSession = {
      user: {
        id: "u-reg",
        name: "Reg User",
        email: "reg@example.test",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      session: {
        id: "s-reg",
        userId: "u-reg",
        token: "sensitive-token-must-never-leak",
        expiresAt: new Date("2030-01-01T00:00:00Z"),
        createdAt: new Date(),
        updatedAt: new Date(),
        ipAddress: "10.0.0.99",
        userAgent: "TestAgent",
      },
    } as Session;
    const safeSession = toClientSession(rawSession);
    expect(JSON.stringify(safeSession)).not.toContain("sensitive-token-must-never-leak");
    expect(JSON.stringify(safeSession)).not.toContain("10.0.0.99");

    // 2. Review optimistic concurrency regression + read-only export + formula neutralization
    mocks.actor = TEST_ACTOR_A;
    const pdfBytes = buildSyntheticInvoicePdfBytes({ invoiceTag: "REG-01" });
    const createRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          name: '=HYPERLINK("https://evil.test","Click")',
          files: [
            {
              filename: "=SUM(1,2).pdf",
              mimeType: "application/pdf",
              sizeBytes: pdfBytes.byteLength,
            },
          ],
        }),
      }),
    );
    const created = (await createRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string }>;
    };
    const docId = created.documents[0]!.id;

    const upInit: RequestInit & { duplex?: "half" } = {
      method: "PUT",
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(pdfBytes.byteLength),
        Origin: TEST_ORIGIN,
      },
      body: streamFromBytes(pdfBytes),
      duplex: "half",
    };
    await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/upload`, upInit),
      docId,
      { sql, b2 },
    );

    // Two competing transitions -> winner succeeds (version 1), stale loser fails 409
    const rev1 = await handleReviewDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          reviewStatus: "verified",
          expectedReviewStatus: null,
          expectedReviewVersion: 0,
        }),
      }),
      docId,
      { sql },
    );
    expect(rev1.status).toBe(200);

    const rev2Stale = await handleReviewDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          reviewStatus: "rejected",
          expectedReviewStatus: null,
          expectedReviewVersion: 0,
        }),
      }),
      docId,
      { sql },
    );
    expect(rev2Stale.status).toBe(409);
    expect(await rev2Stale.json()).toMatchObject({ code: "REVIEW_STATE_CONFLICT" });

    // Export ZIP with formula-prefixed filename & batch name -> sanitized CSV, traversal-free PDF path, read-only state
    const exportRes = await handlePostExport(
      new Request(`${TEST_ORIGIN}/api/exports`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ format: "zip", scope: "batch", batchId: created.batch.id }),
      }),
      { sql, b2 },
    );
    expect(exportRes.status).toBe(200);
    const zip = await JSZip.loadAsync(new Uint8Array(await exportRes.arrayBuffer()));
    const csv = await zip.file("documents.csv")!.async("string");
    expect(csv).toContain("'=SUM(1,2).pdf");
    expect(csv).toContain("'=HYPERLINK");
    expect(persistedDocumentsToCsv([])).toContain("Document ID,Filename");

    // Verify review_version remained 1 (export was strictly read-only)
    const afterExportDoc = await pg.query<{ review_version: number; review_status: string }>(
      `SELECT "review_version", "review_status" FROM "documents" WHERE "id" = $1`,
      [docId],
    );
    expect(afterExportDoc.rows[0]).toEqual({ review_version: 1, review_status: "verified" });

    // 3. Built Nitro Worker bundle fetch() + scheduled() smoke (only when built output exists)
    if (existsSync(BUILT_WORKER_PATH)) {
      const mod = (await import(pathToFileURL(BUILT_WORKER_PATH).href)) as {
        default: {
          fetch: (
            req: Request,
            env: Record<string, unknown>,
            ctx: { waitUntil: (p: Promise<unknown>) => void; passThroughOnException: () => void },
          ) => Promise<Response>;
          scheduled?: (
            controller: { cron?: string; scheduledTime?: number },
            env: Record<string, unknown>,
            ctx: { waitUntil: (p: Promise<unknown>) => void },
          ) => Promise<void>;
        };
      };
      const tasks: Promise<unknown>[] = [];
      const ctx = {
        waitUntil: (p: Promise<unknown>) => tasks.push(p),
        passThroughOnException: () => {},
      };
      const healthRes = await mod.default.fetch(
        new Request("https://gathr.example.test/api/batches"),
        {},
        ctx,
      );
      expect([401, 503]).toContain(healthRes.status);
      if (typeof mod.default.scheduled === "function") {
        await mod.default.scheduled({ cron: "*/5 * * * *" }, {}, ctx);
        await Promise.all(tasks);
      }
    }
  });
});

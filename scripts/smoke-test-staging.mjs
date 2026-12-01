#!/usr/bin/env node
/**
 * Post-deployment synthetic-document smoke test for GATHR staging/preview.
 *
 * Usage:
 *   node scripts/smoke-test-staging.mjs --url https://staging.example.com
 *   GATHR_SMOKE_URL=https://staging.example.com GATHR_SMOKE_COOKIE="better-auth.session_token=..." npm run smoke:staging
 *
 * Safety:
 *   - Uses strictly synthetic in-process PDF bytes (never real customer files).
 *   - Refuses to target PRODUCTION_ORIGIN or any explicit production host.
 */
import { pathToFileURL } from "node:url";

export function buildSyntheticSmokePdfBytes(tag = "gathr-staging-smoke") {
  return new TextEncoder().encode(
    `%PDF-1.4\n% ${tag}\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>\nendobj\n%%EOF\n`,
  );
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Smoke assertion failed: ${message}`);
  }
}

function assertNoLeak(text, label) {
  const lower = text.toLowerCase();
  assert(
    !lower.includes("postgresql://") && !lower.includes("postgres://"),
    `${label} leaked DB URI`,
  );
  assert(!text.includes("gathr/"), `${label} leaked private storage key`);
  assert(!lower.includes("aws4-hmac-sha256"), `${label} leaked S3 auth header`);
  assert(!lower.includes("re_"), `${label} matched Resend secret prefix`);
}

export function validateSmokeTargetUrl(rawUrl, productionOrigin = process.env.PRODUCTION_ORIGIN) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid smoke target URL: ${rawUrl}`);
  }

  const isLocal =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new Error("Smoke target URL must use HTTPS (except localhost for local preview).");
  }

  if (productionOrigin && productionOrigin.trim()) {
    let prod;
    try {
      prod = new URL(productionOrigin);
    } catch {
      throw new Error("Invalid PRODUCTION_ORIGIN configuration; refusing to run smoke test.");
    }
    if (prod.origin === parsed.origin) {
      throw new Error("Refusing to run synthetic mutation smoke test against PRODUCTION_ORIGIN.");
    }
  }
  return parsed.origin;
}

export async function runSyntheticStagingSmokeTest(options) {
  const fetchFn = options.fetchFn ?? fetch;
  const origin = validateSmokeTargetUrl(options.url, options.productionOrigin);

  // 1. Unauthenticated fail-closed + security header checks
  for (const path of ["/api/workspace", "/api/batches", "/api/documents"]) {
    const res = await fetchFn(`${origin}${path}`, { method: "GET" });
    assert(res.status === 401, `Expected 401 on unauthenticated GET ${path}, got ${res.status}`);
    assert(
      res.headers.get("cache-control")?.includes("no-store"),
      `Missing no-store Cache-Control on ${path}`,
    );
    assert(
      res.headers.get("x-content-type-options") === "nosniff",
      `Missing nosniff header on ${path}`,
    );
    assertNoLeak(await res.text(), `unauthenticated ${path}`);
  }

  // 2. Maintenance routes must never be publicly reachable
  for (const internalPath of [
    "/api/maintenance",
    "/api/reconcile",
    "/api/cleanup",
    "/api/outbox",
  ]) {
    const res = await fetchFn(`${origin}${internalPath}`, { method: "POST" });
    assert(res.status === 404, `Expected 404 on ${internalPath}, got ${res.status}`);
  }

  if (!options.cookie) {
    return {
      origin,
      authenticatedFlowExecuted: false,
      summary:
        "Public fail-closed and maintenance-exclusion checks passed (no GATHR_SMOKE_COOKIE supplied).",
    };
  }

  const authHeaders = {
    cookie: options.cookie,
    origin,
  };
  const pdf = buildSyntheticSmokePdfBytes(options.tag ?? "staging-smoke");
  const filename = "synthetic-smoke-invoice.pdf";

  // 3. Create synthetic batch
  const createRes = await fetchFn(`${origin}/api/batches`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Synthetic Staging Smoke",
      files: [{ filename, mimeType: "application/pdf", sizeBytes: pdf.byteLength }],
    }),
  });
  const createText = await createRes.text();
  assertNoLeak(createText, "POST /api/batches");
  assert(
    createRes.status === 201 || createRes.status === 200,
    `Create batch returned ${createRes.status}`,
  );
  const created = JSON.parse(createText);
  const batchId = created.batch?.id;
  const docId = created.documents?.[0]?.id;
  assert(batchId && docId, "Create batch response missing batch.id or documents[0].id");

  try {
    // 4. Upload synthetic PDF
    const uploadRes = await fetchFn(`${origin}/api/documents/${docId}/upload`, {
      method: "PUT",
      headers: {
        ...authHeaders,
        "content-type": "application/pdf",
        "content-length": String(pdf.byteLength),
      },
      body: pdf,
    });
    const uploadText = await uploadRes.text();
    assertNoLeak(uploadText, "PUT /upload");
    assert(uploadRes.status === 200, `Upload returned ${uploadRes.status}`);

    // 5. Finalize batch
    const finalizeRes = await fetchFn(`${origin}/api/batches/${batchId}/finalize`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ allowIncomplete: false }),
    });
    assert(finalizeRes.status === 200, `Finalize returned ${finalizeRes.status}`);

    // 6. Retrieve PDF bytes
    const contentRes = await fetchFn(`${origin}/api/documents/${docId}/content`, {
      method: "GET",
      headers: { cookie: options.cookie },
    });
    assert(contentRes.status === 200, `Content retrieval returned ${contentRes.status}`);
    assert(
      contentRes.headers.get("content-type")?.includes("application/pdf"),
      "Content response missing application/pdf Content-Type",
    );
    assert(
      contentRes.headers.get("cache-control")?.includes("no-store"),
      "Content response missing no-store Cache-Control",
    );
    const downloaded = new Uint8Array(await contentRes.arrayBuffer());
    assert(downloaded.byteLength === pdf.byteLength, "Downloaded PDF size mismatch");

    // 7. Mark reviewed -> verified
    const reviewRes = await fetchFn(`${origin}/api/documents/${docId}/review`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "content-type": "application/json",
        "idempotency-key": crypto.randomUUID(),
      },
      body: JSON.stringify({ reviewStatus: "verified", expectedReviewVersion: 0 }),
    });
    assert(reviewRes.status === 200, `Review returned ${reviewRes.status}`);

    // 8. Export CSV
    const exportRes = await fetchFn(`${origin}/api/exports`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ format: "csv", scope: "batch", batchId }),
    });
    assert(exportRes.status === 200, `Export CSV returned ${exportRes.status}`);
    const csvText = await exportRes.text();
    assertNoLeak(csvText, "POST /api/exports");
    assert(csvText.includes(filename), "CSV export missing synthetic document filename");

    return {
      origin,
      authenticatedFlowExecuted: true,
      batchId,
      documentId: docId,
      summary: "Full synthetic staging upload/retrieval/review/export/delete smoke test passed.",
    };
  } finally {
    // 9. Clean up synthetic batch and queue B2 deletion
    const delRes = await fetchFn(`${origin}/api/batches/${batchId}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    assert(delRes.status === 200, `Synthetic batch cleanup DELETE returned ${delRes.status}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const urlFlagIdx = process.argv.indexOf("--url");
  const targetUrl =
    (urlFlagIdx !== -1 ? process.argv[urlFlagIdx + 1] : undefined) ?? process.env.GATHR_SMOKE_URL;
  if (!targetUrl) {
    console.error("Usage: node scripts/smoke-test-staging.mjs --url <staging-origin>");
    process.exit(2);
  }
  runSyntheticStagingSmokeTest({
    url: targetUrl,
    cookie: process.env.GATHR_SMOKE_COOKIE,
    productionOrigin: process.env.PRODUCTION_ORIGIN,
  })
    .then((result) => {
      console.log(`OK: ${result.summary}`);
    })
    .catch((err) => {
      console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}

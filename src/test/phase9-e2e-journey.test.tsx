/**
 * Phase 9 — Connected End-to-End Integration Suite (Local Integration)
 *
 * Exercises the real connected application stack in-process:
 *   React UI + TanStack Router -> Client Upload Orchestrator / Review Client / Export Dialog
 *   -> Real TanStack Start API Route Handlers -> Real Migrated PostgreSQL (PGlite)
 *   -> Fault-Injectable In-Memory Backblaze B2 Client -> Scheduled Maintenance Worker
 *
 * Uses strictly synthetic invoice PDF fixtures and deterministic lease/schedule controls.
 * Does NOT constitute live Neon, live Backblaze B2, or live Cloudflare deployment verification.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import JSZip from "jszip";
import * as XLSX from "xlsx";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { B2StorageClient } from "@/lib/server/b2-storage";
import type { SqlClient } from "@/lib/server/sql";
import {
  buildSyntheticInvoiceFile,
  createMigratedPglite,
  createMultiDocSyntheticFixture,
  createProgrammableB2,
  createSingleDocSyntheticFixture,
  expireDocumentUploadLease,
  makeB2Error,
  makeCleanupJobsDueNow,
  readFileOrBlobBytes,
  resetWorkspaceTables,
  seedTestUsers,
  TEST_ACTOR_A,
  TEST_BUCKET_NAME,
  TEST_ORIGIN,
  toClientSessionActor,
  type ProgrammableB2Client,
  type TestWorkspaceActor,
} from "./helpers/phase9-e2e-harness";

const harnessMocks = vi.hoisted(() => ({
  actor: null as TestWorkspaceActor | null,
  sql: null as SqlClient | null,
  b2: null as B2StorageClient | null,
  signInEmail: vi.fn(),
  signOut: vi.fn(),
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
      getSession: vi.fn(async () => harnessMocks.actor),
      listUserAccounts: vi.fn(async () => []),
    },
  },
}));
vi.mock("@/lib/server/sql", () => ({
  getSql: () => {
    if (!harnessMocks.sql) throw new Error("Test SQL not initialized");
    return harnessMocks.sql;
  },
}));
vi.mock("@/lib/server/b2-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/b2-storage")>();
  return {
    ...actual,
    getB2StorageClient: () => {
      if (!harnessMocks.b2) throw new Error("Test B2 not initialized");
      return harnessMocks.b2;
    },
  };
});
vi.mock("@/lib/auth/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/functions")>();
  return {
    ...actual,
    getSessionFn: vi.fn(async () =>
      harnessMocks.actor ? toClientSessionActor(harnessMocks.actor) : null,
    ),
  };
});
vi.mock("@/lib/plan/functions", () => ({
  getMyPlanFn: vi.fn(async () => ({ plan: "free" })),
}));
vi.mock("@/lib/auth/client", () => ({
  useSession: vi.fn(() => ({
    data: harnessMocks.actor ? toClientSessionActor(harnessMocks.actor) : null,
    isPending: false,
  })),
  signIn: {
    email: (...args: unknown[]) => harnessMocks.signInEmail(...args),
    social: vi.fn(),
  },
  signUp: { email: vi.fn() },
  signOut: (...args: unknown[]) => harnessMocks.signOut(...args),
  authClient: {
    useSession: vi.fn(() => ({
      data: harnessMocks.actor ? toClientSessionActor(harnessMocks.actor) : null,
      isPending: false,
    })),
    signIn: {
      email: (...args: unknown[]) => harnessMocks.signInEmail(...args),
      social: vi.fn(),
    },
    signOut: (...args: unknown[]) => harnessMocks.signOut(...args),
    listAccounts: vi.fn().mockResolvedValue({ data: [{ providerId: "credential" }] }),
    oneTap: vi.fn().mockResolvedValue(undefined),
    getSession: vi.fn(async () => ({
      data: harnessMocks.actor ? toClientSessionActor(harnessMocks.actor) : null,
    })),
  },
}));
vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectSeparator: () => null,
  SelectScrollUpButton: () => null,
  SelectScrollDownButton: () => null,
}));

import { actions } from "@/lib/gathr/store";
import { uploadOrchestrator } from "@/lib/gathr/upload-orchestrator";
import { claimDocumentUploadAttempt } from "@/lib/server/documents";
import { runScheduledMaintenance } from "@/lib/server/maintenance";
import { routeTree } from "@/routeTree.gen";
import { Route as RootRoute } from "@/routes/__root";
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

interface CapturedDownload {
  filename: string;
  bytes: Uint8Array;
}

interface ActiveUploadHandle {
  url: string;
  abortController: AbortController;
  xhrAbort: () => void;
}

function createConnectedRouter(initialUrl: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
    context: { queryClient },
    defaultPreloadStaleTime: 0,
  });
  return { queryClient, router };
}

async function renderAtRoute(initialUrl: string) {
  const conn = createConnectedRouter(initialUrl);
  await conn.router.load();
  render(
    <QueryClientProvider client={conn.queryClient}>
      <RouterProvider router={conn.router} />
    </QueryClientProvider>,
  );
  return conn;
}

describe("Phase 9 — Connected End-to-End Integration Journey (UI + Routes + PGlite + B2)", () => {
  let pg: PGlite;
  let sql: SqlClient;
  let b2: ProgrammableB2Client;

  const originalFetch = globalThis.fetch;
  const originalXhr = globalThis.XMLHttpRequest;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let activeUploads: ActiveUploadHandle[] = [];
  let blobUrlMap = new Map<string, Blob>();
  let capturedDownloads: CapturedDownload[] = [];
  let xhrNetworkFaultPredicate: ((url: string) => boolean) | null = null;
  let nextDownloadIdx = 0;

  async function dispatchToServerRoutes(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    if (pathname === "/api/workspace") {
      return handleGetWorkspace(request);
    }
    if (pathname === "/api/batches") {
      if (method === "GET") return handleGetBatches(request);
      if (method === "POST") return handlePostBatches(request);
    }
    const finalizeMatch = /^\/api\/batches\/([^/]+)\/finalize$/.exec(pathname);
    if (finalizeMatch) {
      return handleFinalizeBatch(request, decodeURIComponent(finalizeMatch[1]!), {
        sql,
        bucketName: TEST_BUCKET_NAME,
      });
    }
    const batchMatch = /^\/api\/batches\/([^/]+)$/.exec(pathname);
    if (batchMatch) {
      const id = decodeURIComponent(batchMatch[1]!);
      if (method === "GET") return handleGetBatchDetail(request, id);
      if (method === "DELETE") {
        return handleDeleteBatch(request, id, { sql, bucketName: TEST_BUCKET_NAME });
      }
    }
    if (pathname === "/api/documents") {
      return handleListDocuments(request, { sql });
    }
    const uploadMatch = /^\/api\/documents\/([^/]+)\/upload$/.exec(pathname);
    if (uploadMatch) {
      return handleUploadDocument(request, decodeURIComponent(uploadMatch[1]!), { sql, b2 });
    }
    const cancelMatch = /^\/api\/documents\/([^/]+)\/cancel$/.exec(pathname);
    if (cancelMatch) {
      return handleCancelDocumentUpload(request, decodeURIComponent(cancelMatch[1]!), { sql, b2 });
    }
    const heartbeatMatch = /^\/api\/documents\/([^/]+)\/heartbeat$/.exec(pathname);
    if (heartbeatMatch) {
      return handleHeartbeatDocumentUpload(request, decodeURIComponent(heartbeatMatch[1]!), {
        sql,
      });
    }
    const contentMatch = /^\/api\/documents\/([^/]+)\/content$/.exec(pathname);
    if (contentMatch) {
      return handleGetDocumentContent(request, decodeURIComponent(contentMatch[1]!), { sql, b2 });
    }
    const reviewMatch = /^\/api\/documents\/([^/]+)\/review$/.exec(pathname);
    if (reviewMatch) {
      return handleReviewDocument(request, decodeURIComponent(reviewMatch[1]!), { sql });
    }
    const docMatch = /^\/api\/documents\/([^/]+)$/.exec(pathname);
    if (docMatch) {
      const id = decodeURIComponent(docMatch[1]!);
      if (method === "GET") return handleGetDocumentDetail(request, id, { sql });
      if (method === "DELETE") {
        return handleDeleteDocument(request, id, { sql, bucketName: TEST_BUCKET_NAME });
      }
    }
    if (pathname === "/api/exports") {
      return handlePostExport(request, { sql, b2 });
    }
    return new Response(JSON.stringify({ error: `Unhandled test route: ${method} ${pathname}` }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }

  function installConnectedTransport() {
    blobUrlMap = new Map();
    capturedDownloads = [];
    activeUploads = [];
    xhrNetworkFaultPredicate = null;
    nextDownloadIdx = 0;

    URL.createObjectURL = vi.fn((obj: Blob) => {
      const url = `blob:${TEST_ORIGIN}/download-${++nextDownloadIdx}`;
      blobUrlMap.set(url, obj);
      return url;
    });
    URL.revokeObjectURL = vi.fn();

    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      const blob = blobUrlMap.get(this.href);
      if (blob) {
        const filename = this.download || "download";
        void readFileOrBlobBytes(blob).then((bytes) => {
          capturedDownloads.push({ filename, bytes });
        });
      }
    });

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const rawUrl =
          typeof input === "string"
            ? input
            : input instanceof Request
              ? input.url
              : input.toString();
        const resolvedUrl = rawUrl.startsWith("http")
          ? rawUrl
          : `${TEST_ORIGIN}${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`;

        const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
        const method = (input instanceof Request ? input.method : init?.method) ?? "GET";
        if (method !== "GET" && method !== "HEAD" && !headers.has("Origin")) {
          headers.set("Origin", TEST_ORIGIN);
        }

        const req = new Request(resolvedUrl, {
          method,
          headers,
          body: init?.body ?? null,
          signal: init?.signal ?? null,
        });
        return dispatchToServerRoutes(req);
      }),
    );

    class BridgedXMLHttpRequest {
      method = "";
      url = "";
      withCredentials = false;
      headers: Record<string, string> = {};
      status = 0;
      responseText = "";
      upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      private abortController = new AbortController();
      private aborted = false;

      open(method: string, url: string) {
        this.method = method;
        this.url = url;
      }

      setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
      }

      abort() {
        if (this.aborted) return;
        this.aborted = true;
        this.abortController.abort(new DOMException("Aborted by client", "AbortError"));
        this.onabort?.();
      }

      send(body?: Document | XMLHttpRequestBodyInit | null) {
        const fullUrl = this.url.startsWith("http") ? this.url : `${TEST_ORIGIN}${this.url}`;
        const handle: ActiveUploadHandle = {
          url: this.url,
          abortController: this.abortController,
          xhrAbort: () => this.abort(),
        };
        activeUploads.push(handle);

        void (async () => {
          try {
            if (xhrNetworkFaultPredicate?.(this.url)) {
              throw new TypeError("Simulated XHR network failure");
            }

            let bytes: Uint8Array = new Uint8Array(0);
            if (body instanceof Blob) {
              bytes = await readFileOrBlobBytes(body);
            } else if (body instanceof Uint8Array) {
              bytes = body;
            } else if (typeof body === "string") {
              bytes = new TextEncoder().encode(body);
            }

            const headers = new Headers(this.headers);
            headers.set("Origin", TEST_ORIGIN);
            headers.set("Content-Length", String(bytes.byteLength));

            const mid = Math.max(1, Math.floor(bytes.byteLength / 2));
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                if (bytes.byteLength > 1) {
                  controller.enqueue(bytes.subarray(0, mid));
                  controller.enqueue(bytes.subarray(mid));
                } else if (bytes.byteLength > 0) {
                  controller.enqueue(bytes);
                }
                controller.close();
              },
            });

            this.upload.onprogress?.({
              lengthComputable: true,
              loaded: mid,
              total: bytes.byteLength,
            } as ProgressEvent);

            const reqInit: RequestInit & { duplex?: "half" } = {
              method: this.method || "PUT",
              headers,
              body: stream,
              duplex: "half",
              signal: this.abortController.signal,
            };
            const response = await dispatchToServerRoutes(new Request(fullUrl, reqInit));
            if (this.aborted) return;

            this.status = response.status;
            this.responseText = await response.text();
            this.upload.onprogress?.({
              lengthComputable: true,
              loaded: bytes.byteLength,
              total: bytes.byteLength,
            } as ProgressEvent);
            this.onload?.();
          } catch {
            if (this.aborted) return;
            this.status = 0;
            this.responseText = "";
            this.onerror?.();
          } finally {
            activeUploads = activeUploads.filter((item) => item !== handle);
          }
        })();
      }
    }

    vi.stubGlobal("XMLHttpRequest", BridgedXMLHttpRequest as unknown as typeof XMLHttpRequest);
  }

  const rootRouteOpts = RootRoute.options as {
    shellComponent?: ((props: { children: ReactNode }) => ReactNode) | undefined;
  };
  const originalRootShell = rootRouteOpts.shellComponent;

  beforeAll(async () => {
    // Render route outlets directly inside RTL's container; nesting <html>/<body> inside
    // <div> breaks Radix Dialog FocusScope/MutationObserver handling in jsdom@20.
    rootRouteOpts.shellComponent = ({ children }: { children: ReactNode }) => <>{children}</>;
    const db = await createMigratedPglite();
    pg = db.pg;
    sql = db.sql;
    await seedTestUsers(pg);
  }, 60_000);

  afterAll(async () => {
    rootRouteOpts.shellComponent = originalRootShell;
    await pg.close();
  });

  beforeEach(async () => {
    await resetWorkspaceTables(pg);
    b2 = createProgrammableB2(TEST_BUCKET_NAME);
    harnessMocks.sql = sql;
    harnessMocks.b2 = b2;
    harnessMocks.actor = TEST_ACTOR_A;
    harnessMocks.signInEmail.mockImplementation(async () => {
      harnessMocks.actor = TEST_ACTOR_A;
      return { data: { user: TEST_ACTOR_A.user }, error: null };
    });
    harnessMocks.signOut.mockImplementation(async () => {
      harnessMocks.actor = null;
      return { data: { success: true }, error: null };
    });
    actions.release();
    uploadOrchestrator.reset();
    installConnectedTransport();
  });

  afterEach(() => {
    uploadOrchestrator.reset();
    actions.release();
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    globalThis.fetch = originalFetch;
    globalThis.XMLHttpRequest = originalXhr;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("1. Executes full single-PDF connected journey: sign in -> create batch -> upload -> finalize -> reload -> retrieve -> review/approve -> export CSV/XLSX/PDF/ZIP", async () => {
    harnessMocks.actor = null;
    const fixture = createSingleDocSyntheticFixture();
    const docSpec = fixture.items[0]!;

    // 1. Start signed out at /login -> sign in through real LoginPage -> lands on /app
    const { queryClient, router } = createConnectedRouter("/login");
    await router.load();
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText(/Email address/i), {
      target: { value: TEST_ACTOR_A.user.email },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "SyntheticPass123!" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText(/Good morning,/i)).toHaveTextContent("Good morning, Asha.");

    // 2. Navigate to /app/new -> select 1 synthetic invoice PDF -> create batch
    await act(async () => {
      await router.navigate({ to: "/app/new" });
    });
    expect(await screen.findByText(/Bring your documents/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Batch name/i), {
      target: { value: fixture.batchName },
    });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [docSpec.file] } });

    const submitBtn = await screen.findByRole("button", { name: "Create batch (1 PDF)" });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    fireEvent.click(submitBtn);

    // 3. Auto-navigates to /app/batches/:id and streams PDF via PUT /api/documents/:id/upload into PGlite + B2
    expect(await screen.findByRole("heading", { name: fixture.batchName })).toBeInTheDocument();
    expect(
      await screen.findByRole(
        "button",
        { name: `View ${docSpec.spec.filename}` },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(b2.objects.size).toBe(1);

    const dbBatches = await pg.query<{ id: string; status: string }>(
      `SELECT "id", "status" FROM "batches"`,
    );
    expect(dbBatches.rows).toHaveLength(1);
    const batchId = dbBatches.rows[0]!.id;
    expect(dbBatches.rows[0]!.status).toBe("uploaded");

    // 4. Finalize batch -> seals in PostgreSQL
    fireEvent.click(screen.getByRole("button", { name: /Finalize batch/i }));
    expect(await screen.findByText(/Batch finalized:/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Finalize batch/i })).not.toBeInTheDocument();

    // 5. Simulate full browser reload (destroy React tree + reset in-memory client orchestrator + reload router)
    cleanup();
    uploadOrchestrator.reset();
    const reloaded = createConnectedRouter(`/app/batches/${batchId}`);
    await reloaded.router.load();
    render(
      <QueryClientProvider client={reloaded.queryClient}>
        <RouterProvider router={reloaded.router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { name: fixture.batchName })).toBeInTheDocument();
    expect(screen.getByText("Finalized")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: `View ${docSpec.spec.filename}` }),
    ).toBeInTheDocument();

    // 6. Retrieve & verify private PDF stream via View PDF modal + Download
    fireEvent.click(screen.getByRole("button", { name: `View ${docSpec.spec.filename}` }));
    const previewDialog = await screen.findByRole("dialog");
    expect(
      await within(previewDialog).findByTitle(`PDF preview for ${docSpec.spec.filename}`),
    ).toBeInTheDocument();
    fireEvent.click(within(previewDialog).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: `Download ${docSpec.spec.filename}` }));
    await waitFor(() => {
      expect(capturedDownloads.some((d) => d.filename === docSpec.spec.filename)).toBe(true);
    });
    const downloadedPdf = capturedDownloads.find((d) => d.filename === docSpec.spec.filename)!;
    expect(Buffer.from(downloadedPdf.bytes).equals(Buffer.from(docSpec.bytes))).toBe(true);

    // 7. Review & approve through supported workflow -> Verified persisted in PGlite & audit event created
    fireEvent.click(screen.getByRole("button", { name: `Review ${docSpec.spec.filename}` }));
    const reviewDialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(reviewDialog).getByRole("button", { name: "Approve document" })).toBeEnabled();
    });
    fireEvent.click(within(reviewDialog).getByRole("button", { name: "Approve document" }));
    expect(await within(reviewDialog).findByText("Verified")).toBeInTheDocument();
    expect(within(reviewDialog).getByText("Review history (1)")).toBeInTheDocument();
    fireEvent.click(within(reviewDialog).getByRole("button", { name: "Close" }));

    // 8. Navigate to /app/invoices -> document reflects Verified
    await act(async () => {
      await reloaded.router.navigate({ to: "/app/invoices" });
    });
    expect(await screen.findByText(docSpec.spec.filename)).toBeInTheDocument();
    expect(screen.getAllByText("Verified").length).toBeGreaterThanOrEqual(1);

    // 9. Export CSV, XLSX, PDF report, and Combined ZIP via PersistedExportDialog -> verify real payloads
    fireEvent.click(screen.getByRole("button", { name: "Export documents" }));
    const exportDialog = await screen.findByRole("dialog");

    fireEvent.click(within(exportDialog).getByRole("button", { name: /Download CSV/i }));
    await waitFor(() =>
      expect(capturedDownloads.some((d) => d.filename.endsWith(".csv"))).toBe(true),
    );

    fireEvent.click(within(exportDialog).getByText("Excel workbook"));
    fireEvent.click(within(exportDialog).getByRole("button", { name: /Download Excel workbook/i }));
    await waitFor(() =>
      expect(capturedDownloads.some((d) => d.filename.endsWith(".xlsx"))).toBe(true),
    );

    fireEvent.click(within(exportDialog).getByText("PDF report"));
    fireEvent.click(within(exportDialog).getByRole("button", { name: /Download PDF report/i }));
    await waitFor(() =>
      expect(
        capturedDownloads.some(
          (d) => d.filename.endsWith(".pdf") && d.filename !== docSpec.spec.filename,
        ),
      ).toBe(true),
    );

    fireEvent.click(within(exportDialog).getByText("Combined ZIP"));
    fireEvent.click(within(exportDialog).getByRole("button", { name: /Download Combined ZIP/i }));
    await waitFor(() =>
      expect(capturedDownloads.some((d) => d.filename.endsWith(".zip"))).toBe(true),
    );
    fireEvent.click(within(exportDialog).getByRole("button", { name: "Close" }));

    const csvDownload = capturedDownloads.find((d) => d.filename.endsWith(".csv"))!;
    expect(Array.from(csvDownload.bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(csvDownload.bytes);
    expect(csvText.startsWith("\uFEFF")).toBe(true);
    expect(csvText).toContain(docSpec.spec.filename);
    expect(csvText).toContain("Verified");

    const xlsxDownload = capturedDownloads.find((d) => d.filename.endsWith(".xlsx"))!;
    const wb = XLSX.read(xlsxDownload.bytes, { type: "array" });
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets["Documents"]!);
    expect(rows).toHaveLength(1);
    expect(rows[0]!["Filename"]).toBe(docSpec.spec.filename);
    expect(rows[0]!["Review status"]).toBe("Verified");

    const reportDownload = capturedDownloads.find(
      (d) => d.filename.endsWith(".pdf") && d.filename !== docSpec.spec.filename,
    )!;
    expect(new TextDecoder().decode(reportDownload.bytes.slice(0, 5))).toBe("%PDF-");

    const zipDownload = capturedDownloads.find((d) => d.filename.endsWith(".zip"))!;
    const zip = await JSZip.loadAsync(zipDownload.bytes);
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string")) as {
      status: string;
      includedPdfCount: number;
      includedFiles: string[];
    };
    expect(manifest.status).toBe("complete");
    expect(manifest.includedPdfCount).toBe(1);
    const archivedPdfBytes = await zip
      .file(`documents/${docSpec.spec.filename}`)!
      .async("uint8array");
    expect(Buffer.from(archivedPdfBytes).equals(Buffer.from(docSpec.bytes))).toBe(true);

    // 10. Verify /app/batches archive and /app Overview metrics reflect persisted state
    await act(async () => {
      await reloaded.router.navigate({ to: "/app/batches" });
    });
    expect(await screen.findByText(fixture.batchName)).toBeInTheDocument();
    expect(screen.getAllByText("Finalized").length).toBeGreaterThanOrEqual(1);

    await act(async () => {
      await reloaded.router.navigate({ to: "/app" });
    });
    expect(await screen.findByText("1 total document in workspace")).toBeInTheDocument();
    expect(screen.getByText("100% of uploaded PDFs")).toBeInTheDocument();
  }, 45_000);

  it("2. Handles multi-PDF batch with independent document identities, upload states, and review outcomes", async () => {
    const multi = createMultiDocSyntheticFixture();
    const { queryClient, router } = createConnectedRouter("/app/new");
    await router.load();
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    fireEvent.change(await screen.findByLabelText(/Batch name/i), {
      target: { value: multi.batchName },
    });
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: { files: multi.items.map((i) => i.file) },
    });

    const submitBtn = await screen.findByRole("button", { name: "Create batch (3 PDFs)" });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    fireEvent.click(submitBtn);

    // Wait for all 3 distinct PDFs to finish uploading
    for (const item of multi.items) {
      expect(
        await screen.findByRole(
          "button",
          { name: `Review ${item.spec.filename}` },
          { timeout: 5000 },
        ),
      ).toBeInTheDocument();
    }
    expect(b2.objects.size).toBe(3);

    const docsResult = await pg.query<{
      id: string;
      original_filename: string;
      storage_key: string;
    }>(
      `SELECT "id", "original_filename", "storage_key" FROM "documents" ORDER BY "original_filename" ASC`,
    );
    expect(docsResult.rows).toHaveLength(3);
    expect(new Set(docsResult.rows.map((r) => r.id)).size).toBe(3);
    expect(new Set(docsResult.rows.map((r) => r.storage_key)).size).toBe(3);

    // Review doc 1 -> Verified; doc 2 -> Rejected; leave doc 3 -> Unreviewed
    fireEvent.click(
      screen.getByRole("button", { name: `Review ${multi.items[0]!.spec.filename}` }),
    );
    const reviewDialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(within(reviewDialog).getByRole("button", { name: "Approve document" })).toBeEnabled(),
    );
    fireEvent.click(within(reviewDialog).getByRole("button", { name: "Approve document" }));
    expect(await within(reviewDialog).findByText("Verified")).toBeInTheDocument();

    fireEvent.click(within(reviewDialog).getByRole("button", { name: "Next uploaded document" }));
    expect(
      await within(reviewDialog).findByRole("heading", { name: multi.items[1]!.spec.filename }),
    ).toBeInTheDocument();
    fireEvent.click(within(reviewDialog).getByRole("button", { name: "Reject" }));
    const rejectConfirm = await screen.findByRole("button", { name: "Reject document" });
    fireEvent.click(rejectConfirm);
    expect(await within(reviewDialog).findByText("Rejected")).toBeInTheDocument();
    fireEvent.click(within(reviewDialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // Verify independent review statuses persist and filter correctly
    const reviewSelect = screen.getByLabelText("Filter by review status");
    fireEvent.change(reviewSelect, { target: { value: "verified" } });
    expect(screen.getByText(multi.items[0]!.spec.filename)).toBeInTheDocument();
    expect(screen.queryByText(multi.items[1]!.spec.filename)).not.toBeInTheDocument();
    expect(screen.queryByText(multi.items[2]!.spec.filename)).not.toBeInTheDocument();

    // Verified-only export contains exactly doc 1
    fireEvent.change(reviewSelect, { target: { value: "all" } });
    fireEvent.click(screen.getByRole("button", { name: "Export batch" }));
    const exportDialog = await screen.findByRole("dialog");
    fireEvent.click(within(exportDialog).getByLabelText(/Verified only/i));
    fireEvent.click(within(exportDialog).getByRole("button", { name: /Download CSV/i }));
    await waitFor(() =>
      expect(capturedDownloads.some((d) => d.filename.endsWith(".csv"))).toBe(true),
    );

    const verifiedCsv = new TextDecoder().decode(
      capturedDownloads.find((d) => d.filename.endsWith(".csv"))!.bytes,
    );
    expect(verifiedCsv).toContain(multi.items[0]!.spec.filename);
    expect(verifiedCsv).not.toContain(multi.items[1]!.spec.filename);
    expect(verifiedCsv).not.toContain(multi.items[2]!.spec.filename);
  }, 45_000);

  it("3 & 5. Represents partial success accurately, recovers on retry/re-upload without duplicating or overwriting succeeded PDFs", async () => {
    const fileA = buildSyntheticInvoiceFile({
      filename: "partial-ok-01.pdf",
      invoiceTag: "SYN-PART-01",
    });
    const fileB = buildSyntheticInvoiceFile({
      filename: "partial-fail-02.pdf",
      invoiceTag: "SYN-PART-02",
      extraPaddingBytes: 64,
    });
    const fileABytes = await readFileOrBlobBytes(fileA);

    // Inject B2 putObject failure ONLY for the second document
    b2.setPutFault(({ bytes }) => {
      const text = new TextDecoder().decode(bytes);
      if (text.includes("SYN-PART-02")) {
        throw makeB2Error(503, "ServiceUnavailable", true);
      }
    });

    const { queryClient, router } = createConnectedRouter("/app/new");
    await router.load();
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [fileA, fileB] } });
    const submitBtn = await screen.findByRole("button", { name: "Create batch (2 PDFs)" });
    await waitFor(() => expect(submitBtn).toBeEnabled());
    fireEvent.click(submitBtn);

    // PDF 1 succeeds, PDF 2 fails -> UI displays Partial and offers Retry, never false success
    expect(
      await screen.findByRole("button", { name: "Review partial-ok-01.pdf" }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole(
        "button",
        { name: "Retry upload for partial-fail-02.pdf" },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Partial")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Review partial-fail-02.pdf" }),
    ).not.toBeInTheDocument();

    const beforeRetryRows = await pg.query<{
      id: string;
      original_filename: string;
      status: string;
      storage_key: string | null;
      uploaded_at: Date | null;
    }>(
      `SELECT "id", "original_filename", "status", "storage_key", "uploaded_at" FROM "documents" ORDER BY "original_filename"`,
    );
    expect(beforeRetryRows.rows).toHaveLength(2);
    const doc1Before = beforeRetryRows.rows.find(
      (r) => r.original_filename === "partial-ok-01.pdf",
    )!;
    const doc2Before = beforeRetryRows.rows.find(
      (r) => r.original_filename === "partial-fail-02.pdf",
    )!;
    expect(doc1Before.status).toBe("uploaded");
    expect(doc2Before.status).toBe("failed");
    const doc1KeyBefore = doc1Before.storage_key!;
    const doc1UploadedAtBefore = doc1Before.uploaded_at!.toISOString();

    // Simulate reload before retry -> server state remains Partial and offers Re-upload PDF
    const batchId = (await pg.query<{ id: string }>(`SELECT "id" FROM "batches"`)).rows[0]!.id;
    cleanup();
    uploadOrchestrator.reset();
    await renderAtRoute(`/app/batches/${batchId}`);

    expect(await screen.findByText("Partial")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Upload PDF for partial-fail-02.pdf" }),
    ).toBeInTheDocument();

    // Clear B2 fault and re-attach file B -> succeeds without duplicating or overwriting doc 1
    b2.resetFaults();
    const row2 = screen.getByText("partial-fail-02.pdf").closest("li")!;
    const reattachInput = row2.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(reattachInput, { target: { files: [fileB] } });

    expect(
      await screen.findByRole("button", { name: "Review partial-fail-02.pdf" }, { timeout: 5000 }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("Partial")).not.toBeInTheDocument();
      expect(screen.getAllByText("Uploaded", { selector: "span" }).length).toBeGreaterThanOrEqual(
        3,
      );
    });

    const afterRetryRows = await pg.query<{
      id: string;
      original_filename: string;
      status: string;
      storage_key: string | null;
      uploaded_at: Date | null;
    }>(
      `SELECT "id", "original_filename", "status", "storage_key", "uploaded_at" FROM "documents" ORDER BY "original_filename"`,
    );
    expect(afterRetryRows.rows).toHaveLength(2);
    const doc1After = afterRetryRows.rows.find((r) => r.original_filename === "partial-ok-01.pdf")!;
    const doc2After = afterRetryRows.rows.find(
      (r) => r.original_filename === "partial-fail-02.pdf",
    )!;
    expect(doc1After.id).toBe(doc1Before.id);
    expect(doc1After.storage_key).toBe(doc1KeyBefore);
    expect(doc1After.uploaded_at!.toISOString()).toBe(doc1UploadedAtBefore);
    expect(Buffer.from(b2.objects.get(doc1KeyBefore)!).equals(Buffer.from(fileABytes))).toBe(true);
    expect(doc2After.status).toBe("uploaded");
    expect(doc2After.storage_key).not.toBe(doc1KeyBefore);
  }, 45_000);

  it("4 & 6. Reconciles interrupted uploads on reload, blocks finalization during active leases, and recovers stranded server leases", async () => {
    const file1 = buildSyntheticInvoiceFile({ filename: "interrupt-01.pdf", invoiceTag: "INT-01" });
    const file2 = buildSyntheticInvoiceFile({
      filename: "interrupt-02.pdf",
      invoiceTag: "INT-02",
      extraPaddingBytes: 90,
    });

    // Hold file 2 in-flight inside B2 putObject while file 1 finishes
    let releaseFile2Put!: () => void;
    let file2Started!: () => void;
    const file2StartedPromise = new Promise<void>((res) => {
      file2Started = res;
    });
    const file2Gate = new Promise<void>((res) => {
      releaseFile2Put = res;
    });

    b2.setPutFault(async ({ bytes, signal }) => {
      if (new TextDecoder().decode(bytes).includes("INT-02")) {
        file2Started();
        await Promise.race([
          file2Gate,
          new Promise<never>((_, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
              return;
            }
            signal?.addEventListener(
              "abort",
              () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          }),
        ]);
      }
    });

    const createRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          name: "Interrupted Batch",
          files: [
            { filename: file1.name, mimeType: "application/pdf", sizeBytes: file1.size },
            { filename: file2.name, mimeType: "application/pdf", sizeBytes: file2.size },
          ],
        }),
      }),
    );
    const created = (await createRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string; originalFilename: string }>;
    };
    const batchId = created.batch.id;
    const doc1 = created.documents.find((d) => d.originalFilename === file1.name)!;
    const doc2 = created.documents.find((d) => d.originalFilename === file2.name)!;

    uploadOrchestrator.registerBatchFiles(batchId, [
      { documentId: doc1.id, file: file1 },
      { documentId: doc2.id, file: file2 },
    ]);

    await renderAtRoute(`/app/batches/${batchId}`);

    // Wait until doc1 completes and doc2 is actively in B2 putObject
    expect(
      await screen.findByRole("button", { name: `Review ${file1.name}` }, { timeout: 5000 }),
    ).toBeInTheDocument();
    await file2StartedPromise;

    // 6a. UI disables Finalize batch while local upload is active
    expect(screen.getByRole("button", { name: /Finalize batch/i })).toBeDisabled();

    // 6b. Server also enforces lifecycle lock against direct finalization during active lease
    const lockRes = await handleFinalizeBatch(
      new Request(`${TEST_ORIGIN}/api/batches/${batchId}/finalize`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({ allowIncomplete: true }),
      }),
      batchId,
      { sql, bucketName: TEST_BUCKET_NAME },
    );
    expect(lockRes.status).toBe(409);
    expect(await lockRes.json()).toMatchObject({ code: "UPLOAD_IN_PROGRESS" });

    // 4a. Interrupt browser during upload (abort active XHR without confirming cancel) and simulate reload
    const upload2 = activeUploads.find((u) => u.url.includes(doc2.id));
    expect(upload2).toBeDefined();
    upload2?.xhrAbort();
    await waitFor(async () => {
      const row = await pg.query<{ status: string }>(
        `SELECT "status" FROM "documents" WHERE "id" = $1`,
        [doc2.id],
      );
      expect(row.rows[0]?.status).toBe("failed");
    });
    releaseFile2Put();
    cleanup();
    uploadOrchestrator.reset();

    // Reload -> doc2 is failed (never false success), doc1 remains uploaded
    await renderAtRoute(`/app/batches/${batchId}`);
    expect(await screen.findByText("Partial")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Review ${file1.name}` })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: `Upload PDF for ${file2.name}` }),
    ).toBeInTheDocument();

    // 4b. Also prove recovery of a stranded server-side 'uploading' lease after browser crash/reload
    cleanup();
    const wsId = (
      await pg.query<{ workspace_id: string }>(
        `SELECT "workspace_id" FROM "batches" WHERE "id" = $1`,
        [batchId],
      )
    ).rows[0]!.workspace_id;
    await claimDocumentUploadAttempt(sql, {
      workspaceId: wsId,
      documentId: doc2.id,
      bucketName: TEST_BUCKET_NAME,
      declaredSizeBytes: file2.size,
      leaseSeconds: 60,
    });

    await renderAtRoute(`/app/batches/${batchId}`);
    const cancelStalled = await screen.findByRole("button", {
      name: `Cancel upload for ${file2.name}`,
    });
    fireEvent.click(cancelStalled);
    expect(
      await screen.findByRole(
        "button",
        { name: `Upload PDF for ${file2.name}` },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();

    // 4c. And verify stale lease reconciliation via scheduled maintenance after lease expiration
    await claimDocumentUploadAttempt(sql, {
      workspaceId: wsId,
      documentId: doc2.id,
      bucketName: TEST_BUCKET_NAME,
      declaredSizeBytes: file2.size,
      leaseSeconds: 30,
    });
    await expireDocumentUploadLease(pg, doc2.id, 90);
    const maint = await runScheduledMaintenance({ sql, b2 });
    expect(maint.executed).toBe(true);
    expect(maint.reconciliation?.reconciled).toBe(1);

    const doc2AfterReaper = await pg.query<{ status: string; active_attempt_id: string | null }>(
      `SELECT "status", "active_attempt_id" FROM "documents" WHERE "id" = $1`,
      [doc2.id],
    );
    expect(doc2AfterReaper.rows[0]).toEqual({ status: "failed", active_attempt_id: null });
  }, 45_000);

  it("7. Deletes batch through UI, preserves cleanup obligations across transient B2 failure, and completes cleanup via maintenance", async () => {
    const fixture = createSingleDocSyntheticFixture();
    const item = fixture.items[0]!;

    const createRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: TEST_ORIGIN },
        body: JSON.stringify({
          name: "Delete Cleanup Batch",
          files: [
            {
              filename: item.spec.filename,
              mimeType: "application/pdf",
              sizeBytes: item.file.size,
            },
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

    uploadOrchestrator.registerBatchFiles(batchId, [{ documentId: docId, file: item.file }]);
    await renderAtRoute(`/app/batches/${batchId}`);

    expect(
      await screen.findByRole(
        "button",
        { name: `Review ${item.spec.filename}` },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(b2.objects.size).toBe(1);

    // Delete via UI confirmation dialog -> redirects to /app/batches archive
    fireEvent.click(screen.getByRole("button", { name: "Delete batch Delete Cleanup Batch" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete batch" }));
    expect(await screen.findByRole("heading", { name: "All batches" })).toBeInTheDocument();
    expect(await screen.findByText("No batches yet.")).toBeInTheDocument();

    // Batch & documents gone from DB; outbox obligation survives
    const remainingBatches = await pg.query(`SELECT "id" FROM "batches" WHERE "id" = $1`, [
      batchId,
    ]);
    expect(remainingBatches.rows).toHaveLength(0);
    const outboxBefore = await pg.query<{
      id: string;
      status: string;
      reason: string;
      attempt_count: number;
    }>(`SELECT "id", "status", "reason", "attempt_count" FROM "storage_cleanup_outbox"`);
    expect(outboxBefore.rows).toHaveLength(1);
    expect(outboxBefore.rows[0]).toMatchObject({
      status: "pending",
      reason: "batch_deleted",
      attempt_count: 0,
    });

    // Inject transient 503 failure on first cleanup pass -> outbox retries cleanly
    b2.setDeleteFault(() => {
      throw makeB2Error(503, "ServiceUnavailable", true);
    });
    const firstPass = await runScheduledMaintenance({ sql, b2 });
    expect(firstPass.cleanup?.retried).toBe(1);
    expect(firstPass.cleanup?.completed).toBe(0);
    expect(b2.objects.size).toBe(1);

    // Clear fault, advance schedule deterministically, run second pass -> object deleted & job completed
    b2.resetFaults();
    await makeCleanupJobsDueNow(pg);
    const secondPass = await runScheduledMaintenance({ sql, b2 });
    expect(secondPass.cleanup?.completed).toBe(1);
    expect(b2.objects.size).toBe(0);

    const outboxAfter = await pg.query<{ status: string }>(
      `SELECT "status" FROM "storage_cleanup_outbox" WHERE "id" = $1`,
      [outboxBefore.rows[0]!.id],
    );
    expect(outboxAfter.rows[0]!.status).toBe("completed");
  });

  it("Verifies loading, empty, error, recovery UI states and sign-out orchestrator isolation across users", async () => {
    // Loading + empty state on Batches and Invoices when workspace has zero persisted records
    await renderAtRoute("/app/batches");
    expect(screen.getByText(/Loading batches/i)).toBeInTheDocument();
    expect(await screen.findByText("No batches yet.")).toBeInTheDocument();
    cleanup();

    await renderAtRoute("/app/invoices");
    expect(screen.getByText(/Loading workspace documents/i)).toBeInTheDocument();
    expect(await screen.findByText("No invoice documents yet.")).toBeInTheDocument();
    cleanup();

    // Nonexistent batch -> truthful Not Found empty state
    await renderAtRoute("/app/batches/99999999-9999-4999-8999-999999999999");
    expect(screen.getByText(/Loading batch from workspace/i)).toBeInTheDocument();
    expect(await screen.findByText("Batch not found.")).toBeInTheDocument();
    cleanup();

    // User-switch isolation (Phase 9 integration fix): binding a different user discards previous uploads
    actions.bindUser("phase9-user-a");
    const synthFile = buildSyntheticInvoiceFile({
      filename: "user-a-queued.pdf",
      invoiceTag: "USER-A-Q",
    });
    uploadOrchestrator.registerBatchFiles("11111111-1111-4111-8111-111111111111", [
      { documentId: "22222222-2222-4222-8222-222222222222", file: synthFile },
    ]);
    expect(uploadOrchestrator.getBatchEntries("11111111-1111-4111-8111-111111111111").size).toBe(1);

    actions.bindUser("phase9-user-b");
    expect(uploadOrchestrator.getBatchEntries("11111111-1111-4111-8111-111111111111").size).toBe(0);

    // Sign-out isolation through the live /app shell + SignOutDialog -> clears orchestrator and redirects to /login
    actions.release();
    const { router } = await renderAtRoute("/app");
    uploadOrchestrator.registerBatchFiles("11111111-1111-4111-8111-111111111111", [
      { documentId: "22222222-2222-4222-8222-222222222222", file: synthFile },
    ]);
    expect(uploadOrchestrator.getBatchEntries("11111111-1111-4111-8111-111111111111").size).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Sign out" }));

    await waitFor(() => {
      expect(uploadOrchestrator.getBatchEntries("11111111-1111-4111-8111-111111111111").size).toBe(
        0,
      );
    });
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe("/login");
  });
});

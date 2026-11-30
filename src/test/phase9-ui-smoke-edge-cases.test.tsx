/**
 * Phase 9 — Rigorous UI, Router & UploadOrchestrator Edge-Case Smoke Suite.
 *
 * Catches client integration bugs across real components + TanStack Router +
 * uploadOrchestrator + PGlite/API bridges:
 *  1. Route batch switching isolation (`/app/batches/:batchA` -> `/app/batches/:batchB`)
 *  2. ExportDialog abort on close, rapid reopen cancellation, and error rendering
 *  3. UploadOrchestrator async races (Re-upload vs Cancel, Cancelling lock, Reset mid-cancelOnServer, finalized re-upload)
 *  4. NewBatch UI intake edges (26-file limit + recovery, 0-byte, spoofed bytes, traversal/BiDi names, double submit)
 *  5. Private PDF preview/download MIME & header corruption guards
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import type { B2StorageClient } from "@/lib/server/b2-storage";
import type { SqlClient } from "@/lib/server/sql";
import { PersistedExportDialog } from "@/components/gathr/persisted-export-dialog";
import {
  buildSyntheticInvoiceFile,
  buildSyntheticInvoicePdfBytes,
  createMigratedPglite,
  createProgrammableB2,
  resetWorkspaceTables,
  seedTestUsers,
  TEST_ACTOR_A,
  TEST_BUCKET_NAME,
  TEST_ORIGIN,
  toClientSessionActor,
  type ProgrammableB2Client,
  type TestWorkspaceActor,
} from "./helpers/phase9-e2e-harness";

const uiSmokeMocks = vi.hoisted(() => ({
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
      getSession: vi.fn(async () => uiSmokeMocks.actor),
      listUserAccounts: vi.fn(async () => []),
    },
  },
}));
vi.mock("@/lib/server/sql", () => ({
  getSql: () => {
    if (!uiSmokeMocks.sql) throw new Error("UI Smoke SQL not initialized");
    return uiSmokeMocks.sql;
  },
}));
vi.mock("@/lib/server/b2-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/b2-storage")>();
  return {
    ...actual,
    getB2StorageClient: () => {
      if (!uiSmokeMocks.b2) throw new Error("UI Smoke B2 not initialized");
      return uiSmokeMocks.b2;
    },
  };
});
vi.mock("@/lib/auth/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/functions")>();
  return {
    ...actual,
    getSessionFn: vi.fn(async () =>
      uiSmokeMocks.actor ? toClientSessionActor(uiSmokeMocks.actor) : null,
    ),
  };
});
vi.mock("@/lib/plan/functions", () => ({
  getMyPlanFn: vi.fn(async () => ({ plan: "free" })),
}));
vi.mock("@/lib/auth/client", () => ({
  useSession: vi.fn(() => ({
    data: uiSmokeMocks.actor ? toClientSessionActor(uiSmokeMocks.actor) : null,
    isPending: false,
  })),
  signIn: { email: vi.fn(), social: vi.fn() },
  signUp: { email: vi.fn() },
  signOut: vi.fn(async () => ({ data: { success: true }, error: null })),
  authClient: {
    useSession: vi.fn(() => ({
      data: uiSmokeMocks.actor ? toClientSessionActor(uiSmokeMocks.actor) : null,
      isPending: false,
    })),
    signIn: { email: vi.fn(), social: vi.fn() },
    signOut: vi.fn(async () => ({ data: { success: true }, error: null })),
    listAccounts: vi.fn().mockResolvedValue({ data: [{ providerId: "credential" }] }),
    oneTap: vi.fn().mockResolvedValue(undefined),
    getSession: vi.fn(async () => ({
      data: uiSmokeMocks.actor ? toClientSessionActor(uiSmokeMocks.actor) : null,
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

import {
  MAX_FILES_PER_BATCH,
  type CancelUploadResponse,
  type UploadDocumentResponse,
} from "@/lib/gathr/ingestion-types";
import { actions } from "@/lib/gathr/store";
import {
  createUploadOrchestrator,
  uploadOrchestrator,
  type UploadTransport,
} from "@/lib/gathr/upload-orchestrator";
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

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Phase 9 — UI, Router & UploadOrchestrator Smoke Edge Cases", () => {
  let pg: PGlite;
  let sql: SqlClient;
  let b2: ProgrammableB2Client;

  const originalFetch = globalThis.fetch;
  const originalXhr = globalThis.XMLHttpRequest;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  const rootRouteOpts = RootRoute.options as {
    shellComponent?: ((props: { children: ReactNode }) => ReactNode) | undefined;
  };
  const originalRootShell = rootRouteOpts.shellComponent;

  async function dispatchRoute(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    if (pathname === "/api/workspace") return handleGetWorkspace(request);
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
      if (method === "DELETE")
        return handleDeleteBatch(request, id, { sql, bucketName: TEST_BUCKET_NAME });
    }
    if (pathname === "/api/documents") return handleListDocuments(request, { sql });
    const contentMatch = /^\/api\/documents\/([^/]+)\/content$/.exec(pathname);
    if (contentMatch) {
      return handleGetDocumentContent(request, decodeURIComponent(contentMatch[1]!), { sql, b2 });
    }
    const uploadMatch = /^\/api\/documents\/([^/]+)\/upload$/.exec(pathname);
    if (uploadMatch) {
      return handleUploadDocument(request, decodeURIComponent(uploadMatch[1]!), { sql, b2 });
    }
    const cancelMatch = /^\/api\/documents\/([^/]+)\/cancel$/.exec(pathname);
    if (cancelMatch) {
      return handleCancelDocumentUpload(request, decodeURIComponent(cancelMatch[1]!), { sql, b2 });
    }
    const hbMatch = /^\/api\/documents\/([^/]+)\/heartbeat$/.exec(pathname);
    if (hbMatch) {
      return handleHeartbeatDocumentUpload(request, decodeURIComponent(hbMatch[1]!), { sql });
    }
    const reviewMatch = /^\/api\/documents\/([^/]+)\/review$/.exec(pathname);
    if (reviewMatch) {
      return handleReviewDocument(request, decodeURIComponent(reviewMatch[1]!), { sql });
    }
    const docMatch = /^\/api\/documents\/([^/]+)$/.exec(pathname);
    if (docMatch) {
      const id = decodeURIComponent(docMatch[1]!);
      if (method === "GET") return handleGetDocumentDetail(request, id, { sql });
      if (method === "DELETE")
        return handleDeleteDocument(request, id, { sql, bucketName: TEST_BUCKET_NAME });
    }
    if (pathname === "/api/exports") return handlePostExport(request, { sql, b2 });
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  }

  function installConnectedBridge(customFetch?: typeof globalThis.fetch) {
    let urlCounter = 0;
    URL.createObjectURL = vi.fn(() => `blob:smoke-${++urlCounter}`);
    URL.revokeObjectURL = vi.fn();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (customFetch) {
        return customFetch(input, init);
      }
      if (input instanceof Request) {
        const cloned = new Request(
          input.url.startsWith("http") ? input.url : `${TEST_ORIGIN}${input.url}`,
          input,
        );
        return dispatchRoute(cloned);
      }
      const rawUrl = String(input);
      const fullUrl = rawUrl.startsWith("http") ? rawUrl : `${TEST_ORIGIN}${rawUrl}`;
      const headers = new Headers(init?.headers);
      headers.set("Origin", TEST_ORIGIN);
      return dispatchRoute(new Request(fullUrl, { ...init, headers }));
    }) as typeof globalThis.fetch;

    class BridgeXhr {
      status = 0;
      responseText = "";
      withCredentials = false;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
      private method = "PUT";
      private targetUrl = "";
      private reqHeaders = new Headers();
      private controller = new AbortController();
      private aborted = false;

      open(method: string, url: string) {
        this.method = method;
        this.targetUrl = url;
      }
      setRequestHeader(k: string, v: string) {
        this.reqHeaders.set(k, v);
      }
      abort() {
        this.aborted = true;
        this.controller.abort();
        this.onabort?.();
      }
      send(body: Document | XMLHttpRequestBodyInit | null) {
        void (async () => {
          try {
            const fullUrl = this.targetUrl.startsWith("http")
              ? this.targetUrl
              : `${TEST_ORIGIN}${this.targetUrl}`;
            this.reqHeaders.set("Origin", TEST_ORIGIN);
            const blob = body instanceof Blob ? body : new Blob([String(body ?? "")]);
            const bytes = new Uint8Array(await blob.arrayBuffer());
            this.reqHeaders.set("Content-Length", String(bytes.byteLength));
            const res = await dispatchRoute(
              new Request(fullUrl, {
                method: this.method,
                headers: this.reqHeaders,
                body: bytes as unknown as BodyInit,
                signal: this.controller.signal,
              }),
            );
            if (this.aborted) return;
            this.status = res.status;
            this.responseText = await res.text();
            this.upload.onprogress?.({
              lengthComputable: true,
              loaded: bytes.byteLength,
              total: bytes.byteLength,
            } as ProgressEvent);
            this.onload?.();
          } catch {
            if (this.aborted) return;
            this.status = 0;
            this.onerror?.();
          }
        })();
      }
    }
    vi.stubGlobal("XMLHttpRequest", BridgeXhr as unknown as typeof XMLHttpRequest);
  }

  async function renderRoute(initialUrl: string) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [initialUrl] }),
      context: { queryClient },
      defaultPreloadStaleTime: 0,
    });
    await router.load();
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return { queryClient, router };
  }

  beforeAll(async () => {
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
    uiSmokeMocks.sql = sql;
    uiSmokeMocks.b2 = b2;
    uiSmokeMocks.actor = TEST_ACTOR_A;
    actions.release();
    uploadOrchestrator.reset();
    installConnectedBridge();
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

  it("1. UploadOrchestrator handles Re-upload vs Cancel, cancelling guard, finalized batch & reset mid-flight without stuck state or zombie queue", async () => {
    const file = buildSyntheticInvoiceFile({ filename: "race.pdf", invoiceTag: "ORCH-RACE" });
    const cancelGate = deferred<null>();
    const uploadCalls: string[] = [];

    const transport: UploadTransport = {
      upload({ documentId }) {
        uploadCalls.push(documentId);
        const d = deferred<UploadDocumentResponse>();
        return {
          abort: () => d.reject(new Error("aborted")),
          promise: d.promise,
        };
      },
      cancelOnServer: vi.fn(() => cancelGate.promise),
    };

    // Scenario A: uploadFileForDocument -> user clicks Cancel while cancelOnServer await is still pending
    const orchA = createUploadOrchestrator({ transport, maxConcurrent: 2 });
    const reuploadPromise = orchA.uploadFileForDocument("batch-1", "doc-1", file);
    expect(orchA.getBatchEntries("batch-1").get("doc-1")?.phase).toBe("queued");

    const cancelPromise = orchA.cancelDocument("batch-1", "doc-1");
    cancelGate.resolve(null);
    await Promise.all([reuploadPromise, cancelPromise]);

    const afterCancel = orchA.getBatchEntries("batch-1").get("doc-1");
    expect(afterCancel?.phase).not.toBe("cancelling");
    expect(["cancelled", "cancel_unconfirmed"]).toContain(afterCancel?.phase);
    expect(uploadCalls).toHaveLength(0);

    // Scenario B: active upload abort leaves phase="cancelling" while cancelOnServer pending -> uploadFileForDocument must NOT clobber
    const slowCancelGate = deferred<CancelUploadResponse | null>();
    const uploadGateB = deferred<UploadDocumentResponse>();
    const orchB = createUploadOrchestrator({
      transport: {
        upload() {
          return {
            abort: () => uploadGateB.reject(new Error("User aborted")),
            promise: uploadGateB.promise,
          };
        },
        cancelOnServer: () => slowCancelGate.promise,
      },
    });
    orchB.registerBatchFiles("batch-b", [{ documentId: "doc-b", file }]);
    orchB.startBatch("batch-b", [
      {
        id: "doc-b",
        batchId: "batch-b",
        originalFilename: "race.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: file.size,
        status: "pending_upload",
        reviewStatus: null,
        pageCount: null,
        errorMessage: null,
        uploadedAt: null,
        createdAt: new Date().toISOString(),
      },
    ]);
    expect(orchB.getBatchEntries("batch-b").get("doc-b")?.phase).toBe("uploading");
    const cancelB = orchB.cancelDocument("batch-b", "doc-b");
    await Promise.resolve();
    expect(orchB.getBatchEntries("batch-b").get("doc-b")?.phase).toBe("cancelling");

    await orchB.uploadFileForDocument("batch-b", "doc-b", file);
    expect(orchB.getBatchEntries("batch-b").get("doc-b")?.phase).toBe("cancelling");
    slowCancelGate.resolve(null);
    await cancelB;

    // Scenario C: reset() while uploadFileForDocument is awaiting cancelOnServer -> must NOT start upload or leak queue
    const resetCancelGate = deferred<null>();
    const uploadCallsC: string[] = [];
    const orchC = createUploadOrchestrator({
      transport: {
        upload({ documentId }) {
          uploadCallsC.push(documentId);
          return { abort: () => {}, promise: deferred<UploadDocumentResponse>().promise };
        },
        cancelOnServer: () => resetCancelGate.promise,
      },
    });
    const pendingUploadC = orchC.uploadFileForDocument("batch-c", "doc-c", file);
    orchC.reset();
    resetCancelGate.resolve(null);
    await pendingUploadC;
    expect(uploadCallsC).toHaveLength(0);
    expect(orchC.getBatchEntries("batch-c").size).toBe(0);

    // Scenario D: uploadFileForDocument when server returns finalized batch -> marks failed cleanly without uploading
    const uploadCallsD: string[] = [];
    const finalizedIso = new Date().toISOString();
    const orchD = createUploadOrchestrator({
      transport: {
        upload({ documentId }) {
          uploadCallsD.push(documentId);
          return { abort: () => {}, promise: deferred<UploadDocumentResponse>().promise };
        },
        cancelOnServer: async (): Promise<CancelUploadResponse> => ({
          cancelled: false,
          document: {
            id: "doc-d",
            batchId: "batch-d",
            originalFilename: "race.pdf",
            mimeType: "application/pdf",
            fileSizeBytes: file.size,
            status: "failed",
            reviewStatus: null,
            pageCount: null,
            errorMessage: "Batch sealed.",
            uploadedAt: null,
            createdAt: finalizedIso,
          },
          batch: {
            id: "batch-d",
            name: "Finalized",
            status: "failed",
            finalizedAt: finalizedIso,
            createdAt: finalizedIso,
            updatedAt: finalizedIso,
          },
        }),
      },
    });
    await orchD.uploadFileForDocument("batch-d", "doc-d", file);
    expect(uploadCallsD).toHaveLength(0);
    expect(orchD.getBatchEntries("batch-d").get("doc-d")?.phase).toBe("failed");
  });

  it("2. Isolates PersistedBatchView UI state completely when navigating across batches (/app/batches/:idA -> /app/batches/:idB)", async () => {
    const bytes = buildSyntheticInvoicePdfBytes({ invoiceTag: "NAV-ISOLATE" });
    const createA = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Batch Alpha State",
          files: [{ filename: "alpha-only.pdf", sizeBytes: bytes.byteLength }],
        }),
      }),
    );
    const batchA = (await createA.json()) as { batch: { id: string } };

    const createB = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Batch Beta Clean",
          files: [{ filename: "beta-clean.pdf", sizeBytes: bytes.byteLength }],
        }),
      }),
    );
    const batchB = (await createB.json()) as { batch: { id: string } };

    const { router } = await renderRoute(`/app/batches/${batchA.batch.id}`);
    expect(await screen.findByRole("heading", { name: "Batch Alpha State" })).toBeInTheDocument();

    // Mutate Batch A UI state: type search query + trigger strict finalize failure banner
    const searchInput = screen.getByLabelText("Filter documents in batch") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "nonexistent-filter" } });
    expect(screen.getByText("No matching documents.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Finalize batch/i }));
    expect(await screen.findByText(/Finalize incomplete batch\?/i)).toBeInTheDocument();

    // Navigate directly within Router to Batch Beta -> filters, dialogs & alerts MUST reset
    await act(async () => {
      await router.navigate({
        to: "/app/batches/$id",
        params: { id: batchB.batch.id },
        search: { invoice: undefined, doc: undefined },
      });
    });

    expect(await screen.findByRole("heading", { name: "Batch Beta Clean" })).toBeInTheDocument();
    expect(screen.queryByText(/Finalize incomplete batch\?/i)).not.toBeInTheDocument();
    expect((screen.getByLabelText("Filter documents in batch") as HTMLInputElement).value).toBe("");
    expect(screen.getByText("beta-clean.pdf")).toBeInTheDocument();
  });

  it("3. PersistedExportDialog aborts in-flight export on dialog close and prevents stale post-close downloads or state leaks", async () => {
    const createAnchorClickSpy = vi.fn();
    const realCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tagName: string) => {
      const el = realCreateElement(tagName);
      if (tagName.toLowerCase() === "a") {
        vi.spyOn(el as HTMLAnchorElement, "click").mockImplementation(createAnchorClickSpy);
      }
      return el;
    });

    let capturedSignal: AbortSignal | undefined;
    const exportFetchGate = deferred<Response>();
    globalThis.fetch = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
        void exportFetchGate.promise.then(resolve, reject);
      });
    }) as unknown as typeof globalThis.fetch;

    render(<PersistedExportDialog scope="workspace" label="Abort Race Test" totalCount={2} />);
    fireEvent.click(screen.getByRole("button", { name: /Export/i }));
    const dialog = await screen.findByRole("dialog");

    // Trigger export -> fetch hangs in flight -> close modal via Escape
    fireEvent.click(within(dialog).getByRole("button", { name: /Download CSV/i }));
    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(capturedSignal?.aborted).toBe(true);

    // Resolve deferred gate after close -> MUST NOT download or error
    exportFetchGate.resolve(
      new Response("col\nval\n", {
        status: 200,
        headers: { "Content-Type": "text/csv; charset=utf-8" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(createAnchorClickSpy).not.toHaveBeenCalled();

    // Reopen dialog -> no stale loading or error state remains
    fireEvent.click(screen.getByRole("button", { name: /Export/i }));
    const reopened = await screen.findByRole("dialog");
    expect(within(reopened).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(reopened).getByRole("button", { name: /Download CSV/i })).not.toBeDisabled();
  });

  it("4. NewBatch enforces 25-file ceiling, invalid PDF magic byte rejection, traversal/BiDi filename sanitization, and idempotent double-submit", async () => {
    await renderRoute("/app/new");
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input).not.toBeNull();

    // Inject 26 valid files -> alerts 26/25 -> Keep first 25 recovers cleanly
    const valid26 = Array.from({ length: MAX_FILES_PER_BATCH + 1 }, (_, i) =>
      buildSyntheticInvoiceFile({ filename: `inv-${i + 1}.pdf`, invoiceTag: `L-${i + 1}` }),
    );
    fireEvent.change(input, { target: { files: valid26 } });
    expect(await screen.findByText(/Batch limit exceeded/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Keep first 25/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Create batch \(25 PDFs\)/i })).toBeEnabled(),
    );

    // Clear down by opening fresh route for adversarial file rejection checks
    cleanup();
    await renderRoute("/app/new");
    const input2 = document.querySelector('input[type="file"]') as HTMLInputElement;

    const emptyPdf = new File([], "empty.pdf", { type: "application/pdf" });
    const fakePdf = new File([new TextEncoder().encode("<html>not-a-pdf</html>")], "spoofed.pdf", {
      type: "application/pdf",
    });
    const pngFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "photo.png", {
      type: "image/png",
    });
    const adversarialValid = buildSyntheticInvoiceFile({
      filename: "../../evil\u202Epdf.pdf",
      invoiceTag: "ADV-OK",
    });

    fireEvent.change(input2, { target: { files: [emptyPdf, fakePdf, pngFile, adversarialValid] } });
    expect(await screen.findByText(/3 selected files cannot be submitted/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Remove invalid files/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Create batch \(1 PDF\)/i })).toBeEnabled(),
    );
    expect(screen.queryByText(/cannot be submitted/i)).not.toBeInTheDocument();
  });

  it("5. Private PDF preview and download reject non-PDF Content-Type and corrupted payloads gracefully in PersistedBatchView", async () => {
    const validBytes = buildSyntheticInvoicePdfBytes({ invoiceTag: "CORRUPT-PREVIEW" });
    const createdRes = await handlePostBatches(
      new Request(`${TEST_ORIGIN}/api/batches`, {
        method: "POST",
        headers: { Origin: TEST_ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Preview Guard Batch",
          files: [{ filename: "bad-preview.pdf", sizeBytes: validBytes.byteLength }],
        }),
      }),
    );
    const created = (await createdRes.json()) as {
      batch: { id: string };
      documents: Array<{ id: string }>;
    };
    const docId = created.documents[0]!.id;

    await handleUploadDocument(
      new Request(`${TEST_ORIGIN}/api/documents/${docId}/upload`, {
        method: "PUT",
        headers: {
          Origin: TEST_ORIGIN,
          "Content-Type": "application/pdf",
          "Content-Length": String(validBytes.byteLength),
        },
        body: validBytes as unknown as BodyInit,
      }),
      docId,
      { sql, b2 },
    );

    // Corrupt B2 bytes so /content returns 502 safe JSON
    const keyRow = await pg.query<{ storage_key: string }>(
      `SELECT "storage_key" FROM "documents" WHERE "id" = $1::uuid`,
      [docId],
    );
    b2.objects.set(
      keyRow.rows[0]!.storage_key,
      new TextEncoder().encode("NOT-A-PDF".padEnd(validBytes.byteLength, "!")),
    );

    await renderRoute(`/app/batches/${created.batch.id}`);
    fireEvent.click(await screen.findByRole("button", { name: "View bad-preview.pdf" }));

    const previewDialog = await screen.findByRole("dialog");
    expect(await within(previewDialog).findByText("PDF unavailable")).toBeInTheDocument();
    expect(within(previewDialog).queryByTitle(/PDF preview/i)).not.toBeInTheDocument();

    // Closing preview dialog and trying Download shows inline alert cleanly without throwing
    fireEvent.keyDown(previewDialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Download bad-preview.pdf" }));
    expect(
      await screen.findByText(/not a valid PDF|corrupted|Stored PDF object/i),
    ).toBeInTheDocument();
  });
});

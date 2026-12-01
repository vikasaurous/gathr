import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory, createRouter } from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const adminMocks = vi.hoisted(() => ({
  getSessionFn: vi.fn(),
  getAdminAccessFn: vi.fn(),
  getAdminOverviewFn: vi.fn(),
  listAdminUsersFn: vi.fn(),
  getAdminCleanupMonitoringFn: vi.fn(),
  retryCleanupJobFn: vi.fn(),
  setUserPlanFn: vi.fn(),
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@tanstack/react-start/server", () => ({
  getRequestHeaders: vi.fn(() => new Headers()),
  setResponseHeader: vi.fn(),
}));
vi.mock("@/lib/auth/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/functions")>();
  return { ...actual, getSessionFn: (...args: unknown[]) => adminMocks.getSessionFn(...args) };
});
vi.mock("@/lib/plan/functions", () => ({
  getMyPlanFn: vi.fn(async () => ({ plan: "free" })),
}));
vi.mock("@/lib/admin/functions", () => ({
  getAdminAccessFn: (...args: unknown[]) => adminMocks.getAdminAccessFn(...args),
  getAdminOverviewFn: (...args: unknown[]) => adminMocks.getAdminOverviewFn(...args),
  listAdminUsersFn: (...args: unknown[]) => adminMocks.listAdminUsersFn(...args),
  getAdminCleanupMonitoringFn: (...args: unknown[]) =>
    adminMocks.getAdminCleanupMonitoringFn(...args),
  retryCleanupJobFn: (...args: unknown[]) => adminMocks.retryCleanupJobFn(...args),
  setUserPlanFn: (...args: unknown[]) => adminMocks.setUserPlanFn(...args),
}));

import { routeTree } from "@/routeTree.gen";

describe("Phase 10: /admin cleanup worker panel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adminMocks.getSessionFn.mockResolvedValue({
      user: { id: "admin-1", name: "Owner", email: "owner@gathr.example.com", emailVerified: true },
      session: { id: "sess-1", userId: "admin-1", expiresAt: new Date(Date.now() + 60_000) },
    });
    adminMocks.getAdminAccessFn.mockResolvedValue({ isAdmin: true });
    adminMocks.getAdminOverviewFn.mockResolvedValue({
      totalUsers: 1,
      verifiedUsers: 1,
      newUsers7d: 1,
      newUsers30d: 1,
      activeSessions: 1,
      planCounts: { free: 1, pro: 0, business: 0 },
      generatedAt: "2026-11-30T10:00:00.000Z",
    });
    adminMocks.listAdminUsersFn.mockResolvedValue({
      rows: [],
      total: 0,
      page: 1,
      pageSize: 25,
      query: "",
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders cleanup counts and dead-letter Retry button, triggers retryCleanupJobFn, and handles failure", async () => {
    const jobId = "11111111-1111-4111-8111-111111111111";
    adminMocks.getAdminCleanupMonitoringFn.mockResolvedValue({
      processedCount: 12,
      retriedCount: 1,
      failedCount: 1,
      overdueCount: 2,
      pendingCount: 3,
      processingCount: 0,
      attentionJobs: [
        {
          id: jobId,
          reason: "batch_deleted",
          status: "dead_letter",
          attemptCount: 5,
          maxAttempts: 5,
          lastError: "Storage temporarily unreachable",
          scheduledAt: "2026-11-30T09:50:00.000Z",
          lockedUntil: null,
          createdAt: "2026-11-30T09:40:00.000Z",
        },
      ],
      generatedAt: "2026-11-30T10:00:00.000Z",
    });
    adminMocks.retryCleanupJobFn.mockResolvedValueOnce({
      id: jobId,
      status: "pending",
      reason: "batch_deleted",
    });

    const queryClient = new QueryClient();
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/admin"] }),
      context: { queryClient },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Cleanup worker")).toBeInTheDocument();
    expect(screen.getByText("11111111")).toBeInTheDocument();
    expect(screen.getByText("Storage temporarily unreachable")).toBeInTheDocument();

    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(adminMocks.retryCleanupJobFn).toHaveBeenCalledWith({ data: { jobId } });
    });

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    adminMocks.retryCleanupJobFn.mockRejectedValueOnce(new Error("conflict"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("Couldn't requeue the cleanup job. Please try again."),
    ).toBeInTheDocument();
    errSpy.mockRestore();
  });
});

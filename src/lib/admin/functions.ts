import { createServerFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import { PLAN_IDS } from "@/lib/gathr/plans";
import { resolveSession } from "@/lib/server/auth-session";
import { getServerEnv } from "@/lib/server/env";
import { isAdminUser } from "@/lib/server/admin-access";
import {
  fetchAdminOverview,
  fetchAdminUsers,
  getAdminSql,
  requireAdmin,
  setUserPlan,
  type AdminOverview,
  type AdminUserPage,
} from "@/lib/server/admin";
import {
  getCleanupOutboxMonitoring,
  requeueDeadLetterCleanupJob,
  type CleanupOutboxMonitoring,
} from "@/lib/server/lifecycle";
import { sanitizeErrorForLog } from "@/lib/server/lifecycle-log";

/**
 * Lightweight check used by the route guard and navigation.
 * Returns only a boolean — never the allowlist — and never throws for non-admins.
 */
export const getAdminAccessFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ isAdmin: boolean }> => {
    try {
      const session = await resolveSession();
      const isAdmin = isAdminUser(session?.user, getServerEnv().ADMIN_EMAILS);
      setResponseHeader("Cache-Control", "private, no-store");
      return { isAdmin };
    } catch (err) {
      console.error("[getAdminAccessFn] failed:", sanitizeErrorForLog(err));
      return { isAdmin: false };
    }
  },
);

export const getAdminOverviewFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<AdminOverview> => {
    await requireAdmin();
    return fetchAdminOverview(getAdminSql());
  },
);

const usersInput = z.object({
  page: z.number().int().min(1).max(100000).default(1),
  q: z.string().trim().max(100).default(""),
});

export const listAdminUsersFn = createServerFn({ method: "GET" })
  .inputValidator(usersInput)
  .handler(async ({ data }): Promise<AdminUserPage> => {
    await requireAdmin();
    return fetchAdminUsers(getAdminSql(), { page: data.page, query: data.q });
  });

const planInput = z.object({
  userId: z.string().trim().min(1).max(128),
  plan: z.enum(PLAN_IDS),
});

/** Manually assigns a plan to a user. POST, admin-only, validated and audit-logged. */
export const setUserPlanFn = createServerFn({ method: "POST" })
  .inputValidator(planInput)
  .handler(async ({ data }) => {
    const admin = await requireAdmin();
    const result = await setUserPlan(getAdminSql(), {
      userId: data.userId,
      plan: data.plan,
      adminId: admin.userId,
    });
    console.info("[admin] plan changed", {
      by: admin.userId,
      userId: result.userId,
      plan: result.plan,
    });
    return result;
  });

export const getAdminCleanupMonitoringFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<CleanupOutboxMonitoring> => {
    await requireAdmin();
    return getCleanupOutboxMonitoring(getAdminSql());
  },
);

const cleanupJobInput = z.object({
  jobId: z.string().uuid(),
});

/** Requeues a dead-lettered cleanup job without exposing private storage keys. */
export const retryCleanupJobFn = createServerFn({ method: "POST" })
  .inputValidator(cleanupJobInput)
  .handler(async ({ data }) => {
    const admin = await requireAdmin();
    const result = await requeueDeadLetterCleanupJob(getAdminSql(), data.jobId);
    console.info("[admin] cleanup job requeued", {
      by: admin.userId,
      cleanupJobId: result.id,
      reason: result.reason,
    });
    return result;
  });

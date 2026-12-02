import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { AppShell } from "@/components/gathr/app-sidebar";
import { usePendingReviewBadgeCount } from "@/lib/gathr/review-client";
import { actions } from "@/lib/gathr/store";
import { getSessionFn } from "@/lib/auth/functions";
import { getMyPlanFn } from "@/lib/plan/functions";

export const Route = createFileRoute("/app")({
  beforeLoad: async () => {
    // Server-side session check using TanStack Start server function.
    // Executes on server in SSR and via RPC from browser with session cookies.
    const session = await getSessionFn();
    if (!session) {
      throw redirect({ to: "/login" });
    }
    // Never show another account's in-memory workspace data (client only; the server
    // renders from a fixed snapshot).
    if (typeof window !== "undefined") actions.bindUser(session.user.id);
    // Fresh on every navigation, so a plan changed by the owner shows up right away.
    const { plan } = await getMyPlanFn();
    return { session, plan };
  },
  head: () => ({
    meta: [
      { title: "Workspace — gathr" },
      { name: "description", content: "Your gathr invoice processing workspace." },
      { property: "og:title", content: "Workspace — gathr" },
      { property: "og:description", content: "Your gathr invoice processing workspace." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: AppLayout,
});

function AppLayout() {
  const pending = usePendingReviewBadgeCount();
  const { session, plan } = Route.useRouteContext();
  const user = session?.user;
  const displayName = user?.name?.trim() || user?.email || "Account";
  const firstName = displayName.split(/\s+/)[0] || "Workspace";
  const workspaceLabel = `${firstName}'s Workspace`;
  const initials =
    displayName
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w[0])
      .join("")
      .slice(0, 2)
      .toUpperCase() || "A";
  return (
    <AppShell
      plan={plan}
      displayName={displayName}
      workspaceLabel={workspaceLabel}
      initials={initials}
      pending={pending}
    >
      <Outlet />
    </AppShell>
  );
}
